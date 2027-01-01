import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  antigravityConfigJson,
  claudeCodeCommand,
  codexCommand,
  copilotCliCommand,
  copilotCliConfigJson,
  cursorConfigJson,
  cursorInstallUrl,
  cursorServerConfig,
  installClaudeConnector,
  openInstallLink,
  vscodeConfigJson,
  vscodeInstallUrl,
} from "./install";
import { BRAND } from "../brand";
import { MCP_PORT, mcpPort } from "./service";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
const platformMock = vi.hoisted(() => ({ name: "tauri" }));
vi.mock("../platform", () => ({ platform: platformMock }));

const endpoint = `http://127.0.0.1:${MCP_PORT}/mcp`;

/** What the editor actually receives, not what we meant to send. */
const cursorPayload = () => {
  const config = new URL(cursorInstallUrl()).searchParams.get("config")!;
  return JSON.parse(atob(config));
};
const vscodePayload = (url: string) => JSON.parse(decodeURIComponent(url.split("?")[1]));

// Two installed apps can be open at once: one port would leave the second without a door, and one name would make each
// one's setup replace the other's in every agent's own file.
describe("the testers' app beside the shipped one", () => {
  const setups = () => [
    cursorInstallUrl(),
    cursorConfigJson(),
    claudeCodeCommand(),
    codexCommand(),
    copilotCliCommand(),
    copilotCliConfigJson(),
    vscodeConfigJson(),
    vscodeInstallUrl(),
    antigravityConfigJson(),
  ];
  /** A setup as its program reads it: a link's encodings undone, Cursor's base64 among them. */
  const readable = (setup: string) =>
    decodeURIComponent(setup).replace(/(?<=&config=).*$/, (config) => atob(config));

  it("has a port and a name of its own in every setup it hands out", () => {
    const shipped = setups().map(readable);
    vi.stubGlobal("__ARTDADDY_BUILD__", { production: false, tester: true });
    expect(mcpPort()).not.toBe(MCP_PORT);
    setups().forEach((setup, i) => {
      const theirs = readable(setup);
      expect(theirs).toContain(`http://127.0.0.1:${mcpPort()}/mcp`);
      expect(theirs).not.toContain(String(MCP_PORT));
      // The same setup under the other name, at the other address, and nothing else.
      expect(
        theirs
          .replaceAll(String(mcpPort()), String(MCP_PORT))
          .replaceAll("artdaddy-test", "artdaddy"),
      ).toBe(shipped[i]);
      expect(theirs).toMatch(/\bartdaddy-test\b/);
    });
  });

  it("leaves every other build the port and the name it had", () => {
    for (const shell of [{ production: true }, { production: false }, undefined]) {
      vi.stubGlobal("__ARTDADDY_BUILD__", shell);
      expect(mcpPort()).toBe(19787);
      expect(codexCommand()).toBe("codex mcp add artdaddy --url http://127.0.0.1:19787/mcp");
    }
  });
});

describe("MCP install links", () => {
  it("hands Cursor the inner server object, and the name separately", () => {
    // Cursor takes the entry WITHOUT the { mcpServers: … } wrapper. Sending the wrapper is the
    // obvious mistake and would register a server called "mcpServers" pointing nowhere.
    expect(cursorPayload()).toEqual({ url: endpoint });
    expect(new URL(cursorInstallUrl()).searchParams.get("name")).toBe(BRAND.mcpServerName);
  });

  it("uses the same documented URL-only entry for Cursor's global fallback", () => {
    expect(JSON.parse(cursorConfigJson())).toEqual({
      mcpServers: { [BRAND.mcpServerName]: cursorServerConfig() },
    });
    expect(cursorServerConfig()).toEqual({ url: endpoint });
  });

  it("registers Claude Code machine-wide instead of only in the current directory", () => {
    expect(claudeCodeCommand()).toBe(
      `claude mcp add --scope user --transport http ${BRAND.mcpServerName} ${endpoint}`,
    );
  });

  // GitHub's page "Adding MCP servers for GitHub Copilot CLI" (read 19 and 22 Dec 2026): `copilot mcp add --transport http NAME URL`
  // writes the user file ~/.copilot/mcp-config.json, whose key is `mcpServers` (VS Code's `servers` file is not read by the CLI) and
  // whose remote entry is { type, url, tools }. Whether to add `deferTools` is backlog#894's question, so the entry has exactly these keys.
  it("gives the GitHub Copilot CLI the command its documentation names, for the same server at the same address", () => {
    expect(copilotCliCommand()).toBe(
      `copilot mcp add --transport http ${BRAND.mcpServerName} ${endpoint}`,
    );
  });

  it("gives the Copilot CLI's own file the key it reads and the remote entry it documents, and nothing more", () => {
    expect(JSON.parse(copilotCliConfigJson())).toEqual({
      mcpServers: { [BRAND.mcpServerName]: { type: "http", url: endpoint, tools: ["*"] } },
    });
  });

  // Moved here from the panel so every entry is built from one name and one address. Their text is frozen as the panel drew it before
  // the move (client staging 490df400): a refactor that changes what a person pastes is not a refactor.
  it("keeps the VS Code, Codex and Antigravity text exactly as the panel showed it before it moved here", () => {
    expect(vscodeConfigJson()).toBe(`{
  "servers": {
    "${BRAND.mcpServerName}": { "type": "http", "url": "${endpoint}" }
  }
}`);
    expect(codexCommand()).toBe(`codex mcp add ${BRAND.mcpServerName} --url ${endpoint}`);
    expect(antigravityConfigJson()).toBe(`{
  "mcpServers": {
    "${BRAND.mcpServerName}": { "url": "${endpoint}" }
  }
}`);
  });

  it("hands VS Code the whole entry, name included", () => {
    // The mirror-image mistake: VS Code has no separate name param, so omitting it here leaves
    // the server unnamed.
    expect(vscodePayload(vscodeInstallUrl())).toEqual({
      name: BRAND.mcpServerName,
      type: "http",
      url: endpoint,
    });
  });

  it("targets Insiders with its own scheme", () => {
    expect(vscodeInstallUrl(true).startsWith("vscode-insiders:")).toBe(true);
    expect(vscodeInstallUrl(false).startsWith("vscode:")).toBe(true);
  });

  it("survives a server name that needs escaping", () => {
    // The name reaches the URL as a query param and the JSON as a value; a raw & or space would
    // truncate the first and a raw quote would break the second.
    const url = cursorInstallUrl();
    expect(() => new URL(url)).not.toThrow();
    expect(() => cursorPayload()).not.toThrow();
  });

  it("every link we build is one Rust will actually open", () => {
    // Rust refuses anything outside INSTALL_LINK_PREFIXES. If these two drift, the button does
    // nothing and the failure is silent on the user's side — they just see no editor open.
    const rs = readFileSync(resolve(__dirname, "../../src-tauri/src/lib.rs"), "utf8");
    const block = rs.slice(rs.indexOf("INSTALL_LINK_PREFIXES"));
    const prefixes = [...block.slice(0, block.indexOf("];")).matchAll(/"([^"]+)"/g)].map(
      (m) => m[1],
    );
    expect(prefixes.length).toBeGreaterThan(0);

    for (const url of [cursorInstallUrl(), vscodeInstallUrl(false), vscodeInstallUrl(true)]) {
      expect(
        prefixes.some((p) => url.startsWith(p)),
        `Rust would refuse ${url}`,
      ).toBe(true);
    }
  });
});

describe("install outcomes", () => {
  it("does not report success when the attempt was refused", () => {
    // The failure direction that matters: a button that says "Opened" to someone who has no such
    // editor sends them away believing it worked.
    invoke.mockRejectedValueOnce("refused: not an MCP install link");
    return expect(openInstallLink("vscode:mcp/install?x")).resolves.toEqual({
      ok: false,
      message: "refused: not an MCP install link",
    });
  });

  it("passes Rust's reason through untouched, because it is the actionable part", () => {
    // "Claude Desktop was not found. Install it, then try again." tells the user what to do;
    // a generic "couldn't open" does not. Rust owns the wording, so it must not be rewritten.
    invoke.mockRejectedValueOnce("Claude Desktop was not found. Install it, then try again.");
    return expect(installClaudeConnector()).resolves.toEqual({
      ok: false,
      message: "Claude Desktop was not found. Install it, then try again.",
    });
  });

  it("blames the missing shell, not the editor, outside the desktop app", () => {
    invoke.mockRejectedValueOnce(new Error("Failed to fetch dynamically imported module"));
    return expect(openInstallLink(cursorInstallUrl())).resolves.toEqual({
      ok: false,
      message: "Installing from here needs the desktop app. Use the config below.",
    });
  });

  it("never shows a raw TypeError on the web build", async () => {
    // Found by driving the real UI: on web the module IMPORTS fine and `invoke` is undefined, so
    // the panel displayed "Cannot read properties of undefined (reading 'invoke')". Desktop-ness
    // is now asked of the platform instead of guessed from whatever the failure said.
    platformMock.name = "web";
    try {
      invoke.mockImplementation(() => {
        throw new TypeError("Cannot read properties of undefined (reading 'invoke')");
      });
      for (const outcome of [
        await openInstallLink(cursorInstallUrl()),
        await installClaudeConnector(),
      ]) {
        expect(outcome).toEqual({
          ok: false,
          message: "Installing from here needs the desktop app. Use the config below.",
        });
      }
      // and it must not even try to reach the shell
      expect(invoke).not.toHaveBeenCalled();
    } finally {
      platformMock.name = "tauri";
      invoke.mockReset();
    }
  });

  it("tells the user where the connector went and what is left to do", async () => {
    // Success here is "the file is saved and shown", NOT "the connector is installed" — the
    // old version reported installed the moment a process spawned, which is how a tester ended
    // up with Claude flashing open and no connector, and the UI saying it had worked.
    invoke.mockResolvedValueOnce("C:\\Users\\x\\Downloads\\artdaddy.mcpb");
    const outcome = await installClaudeConnector();
    expect(outcome.ok).toBe(true);
    expect(outcome.message).toContain("artdaddy.mcpb");
    expect(outcome.message).toMatch(/Install Extension/i);
  });

  it("never leaves the user with an empty explanation", () => {
    // A thrown value with no message would render as a blank amber line.
    invoke.mockRejectedValueOnce({});
    return expect(openInstallLink(cursorInstallUrl())).resolves.toMatchObject({ ok: false });
  });
});

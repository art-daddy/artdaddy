// Every setup the Connect panel hands out, built here from one server name and one address, so no entry can point
// somewhere the others do not.
//
// Cursor and VS Code both register a server from a URL, so the app can hand the OS a link and
// let the editor write its own config. Claude Code, Codex and the GitHub Copilot CLI have no such
// scheme — they are CLI only, so those stay as a copyable command rather than a button that
// pretends to be one.
//
// The two link formats differ in a way that is easy to get backwards:
//   Cursor  — base64 of the INNER server object, with the name as a separate query param.
//   VS Code — url-encoded JSON of the WHOLE entry, name included, after the scheme.
import { BRAND, IDENTITY } from "../brand";
import { platform } from "../platform";
import { shellSaysTesterBuild } from "../platform/buildProfile";
import { mcpPort } from "./service";

const endpoint = (): string => `http://127.0.0.1:${mcpPort()}/mcp`;
/** The testers' app has a name of its own, so setting it up leaves the shipped app's entry where it is. */
const serverName = (): string =>
  shellSaysTesterBuild() ? IDENTITY.testerBuild.productName : BRAND.mcpServerName;
/** A name or an address as a JSON string, so a value that needs escaping cannot break the file it is pasted into. */
const quoted = (value: string): string => JSON.stringify(value);

export function cursorServerConfig(): { url: string } {
  return { url: endpoint() };
}

export function cursorInstallUrl(): string {
  const config = btoa(JSON.stringify(cursorServerConfig()));
  return `https://cursor.com/en/install-mcp?name=${encodeURIComponent(serverName())}&config=${encodeURIComponent(config)}`;
}

export function cursorConfigJson(): string {
  return JSON.stringify({ mcpServers: { [serverName()]: cursorServerConfig() } }, null, 2);
}

export function claudeCodeCommand(): string {
  return `claude mcp add --scope user --transport http ${serverName()} ${endpoint()}`;
}

export function codexCommand(): string {
  return `codex mcp add ${serverName()} --url ${endpoint()}`;
}

/** GitHub's "Adding MCP servers for GitHub Copilot CLI": this writes the user's ~/.copilot/mcp-config.json. The CLI reads
 *  neither VS Code's file nor an install link. */
export function copilotCliCommand(): string {
  return `copilot mcp add --transport http ${serverName()} ${endpoint()}`;
}

/** The same server for pasting into ~/.copilot/mcp-config.json: its key is `mcpServers` (VS Code's is `servers`) and a remote
 *  server is `{ type, url, tools }`, `["*"]` being every tool (the command's default too). */
export function copilotCliConfigJson(): string {
  return `{
  "mcpServers": {
    ${quoted(serverName())}: {
      "type": "http",
      "url": ${quoted(endpoint())},
      "tools": ["*"]
    }
  }
}`;
}

/** The oldest GitHub Copilot CLI whose `mcp add` keeps an entry already saved under the same name. The official Windows build of
 *  1.0.108 exits 0 and replaces an invalid or incomplete one (a hand-typed `"type": "https"`, no `url`) with its own, losing that
 *  entry's headers and tool list; 1.0.110 refuses and keeps it. Both keep every other entry (replayed on a throwaway profile,
 *  22 Dec 2026). */
export const COPILOT_CLI_KEEPS_ENTRIES_FROM = "1.0.110";

/** Said next to the command, so a person reads what it needs before running it, and where to go with an older CLI. */
export function copilotCliNeeds(): string {
  return `Needs GitHub Copilot CLI ${COPILOT_CLI_KEEPS_ENTRIES_FROM} or newer (check with copilot --version). An older one can overwrite an existing ${serverName()} entry, so update it first or use the file below.`;
}

/** The words beside the file: pasted over a file that already exists, the whole block would drop every other server in it. */
export function copilotCliFileNote(): string {
  return `Or edit ~/.copilot/mcp-config.json yourself: if it exists, add the ${quoted(serverName())} entry inside its "mcpServers" and keep the rest (don't replace the file); if not, save this as that file.`;
}

/** For .vscode/mcp.json, whose key is `servers`; vscodeInstallUrl hands VS Code the same server. */
export function vscodeConfigJson(): string {
  return `{
  "servers": {
    ${quoted(serverName())}: { "type": "http", "url": ${quoted(endpoint())} }
  }
}`;
}

/** For ~/.gemini/config/mcp_config.json: Antigravity's key is `url` (`serverUrl` is the old spelling). */
export function antigravityConfigJson(): string {
  return `{
  "mcpServers": {
    ${quoted(serverName())}: { "url": ${quoted(endpoint())} }
  }
}`;
}

export function vscodeInstallUrl(insiders = false): string {
  const entry = JSON.stringify({ name: serverName(), type: "http", url: endpoint() });
  return `${insiders ? "vscode-insiders" : "vscode"}:mcp/install?${encodeURIComponent(entry)}`;
}

/** Why an install attempt ended the way it did. The message is shown verbatim, so it has to say
 *  what the user should DO — "couldn't open" tells them nothing they can act on. */
export type InstallOutcome = { ok: true; message?: string } | { ok: false; message: string };

const NO_DESKTOP = "Installing from here needs the desktop app. Use the config below.";

/** Outside the desktop shell there is nothing to hand a link to. Asked of the platform rather
 *  than inferred from whatever the failure happened to say: on the web build the import SUCCEEDS
 *  and `invoke` is simply undefined, so the user was shown "Cannot read properties of undefined
 *  (reading 'invoke')" — a developer's error message in a product surface. */
const onDesktop = (): boolean => platform.name === "tauri";

/** Open an install link through the Rust allowlist.
 *
 *  A resolved promise means the OS ACCEPTED the url — not that anything was installed. Windows
 *  reports success for a scheme nobody registered, so a button wired straight to this would say
 *  "done" to a user who has no such editor. Callers must keep the copyable config visible. */
export async function openInstallLink(url: string): Promise<InstallOutcome> {
  if (!onDesktop()) return { ok: false, message: NO_DESKTOP };
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("open_install_link", { url });
    return { ok: true };
  } catch (e) {
    return { ok: false, message: reason(e) };
  }
}

/** Save the bundled `.mcpb` where the user can reach it and reveal it.
 *
 *  It used to hand the file to Claude Desktop and report success as soon as the process
 *  spawned — which installed nothing when Claude was already running (the argument was
 *  dropped) and made the Store build open and immediately exit. Both read as success.
 *  Revealing the file works regardless, and the message says what is left to do. */
export async function installClaudeConnector(): Promise<InstallOutcome> {
  if (!onDesktop()) return { ok: false, message: NO_DESKTOP };
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const path = await invoke<string>("reveal_mcp_bundle");
    return {
      ok: true,
      message: `Saved to ${path}. In Claude Desktop: Settings → Extensions → Install Extension, then pick that file.`,
    };
  } catch (e) {
    return { ok: false, message: reason(e) };
  }
}

function reason(e: unknown): string {
  const text = typeof e === "string" ? e : e instanceof Error ? e.message : "";
  // Rust's own refusals read as instructions; anything else is an internals failure the user can
  // do nothing with, so it becomes the actionable fallback rather than a stack-trace fragment.
  if (!text || /invoke|dynamically imported|is not a function|undefined|__TAURI/i.test(text))
    return NO_DESKTOP;
  return text;
}

// Every tool call the app records keeps what was sent and what came back, cut to a length (createToolTrace and
// recordToolCall), and every reply of the agent keeps its text (recordAgentOutput): the agent's own calls, each call a
// program makes over MCP, and the export the File menu runs. Both privacy documents (the app's PRIVACY.txt and the
// website's privacy page) must say so, in the same words (art-daddy/backlog#20). Until 29 Nov 2026 both said of MCP
// "Never what that program asks for", while every call over MCP was stored with what it sent and what came back.
// The two items are pinned whole, because their words are the owner's to change; the lengths they name are read from what
// the code really keeps, so a change of either fails here until the other follows.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./config")>()),
  apiBase: () => "https://example.invalid",
}));
vi.mock("./auth", () => ({
  hasSession: async () => true,
  authedFetch: async () => ({ ok: true }) as Response,
}));
vi.mock("../platform/host", () => ({
  hostInfo: () => ({ os: "windows", arch: "x86_64" }),
  resolveHostInfo: async () => undefined,
}));
vi.mock("../platform", () => ({ platform: { name: "tauri" } }));

import {
  __bufferedAgentEvents,
  __resetAgentEvents,
  agentEventContext,
  createToolTrace,
  recordAgentOutput,
} from "./agentEvents";
import { useAuth } from "../store/auth";

const APP = path.resolve(__dirname, "..", "..", "src-tauri", "PRIVACY.txt");
// The landing repository: the checkout ARTDADDY_LANDING_DIR names, else the one beside this repository. CI has neither,
// so the website's cases are skipped there; a named checkout must have the page.
const NAMED_LANDING = process.env.ARTDADDY_LANDING_DIR;
const LANDING = NAMED_LANDING || path.resolve(__dirname, "..", "..", "..", "akaru-landing");
const SITE = path.join(LANDING, "landing", "privacy.html");

/** The item on what the agent's tool calls and replies keep, every word of it, as drafted for the owner (29 Nov 2026). */
const TOOLS_ITEM = [
  "each tool the agent calls: its name, what it sent and what came back (each cut to the first 2,000 characters),",
  "whether it worked and how long it took; and the text of the agent's replies (up to 20,000 characters each). The same",
  "is recorded for each tool another program calls over MCP (see below), and for the export tool when you export from",
  "the File menu, including the folder and file name you chose. Unlike the records below that are words and numbers",
  "only, these can contain file names, folder paths on your computer, words spoken in your footage, what an AI model",
  "said about it, and text written by you, the agent or the other program. They are stored with your account ID and",
  "email address and kept for 400 days;",
].join(" ");

/** The MCP item, every word of it: what is kept about a program that drives the app, and about each tool it calls. */
const MCP_ITEM = [
  "when another program drives ArtDaddy over MCP (Claude Code, Claude Desktop, Cursor, VS Code, Codex and others):",
  "which program it is, by the name and version it announces, that MCP was switched on or off, and that a connection",
  "or a settings file for it was made; and whether ArtDaddy could open its MCP port, how long it waited for it, and,",
  "when something else held it, only what kind of holder it was (another copy of ArtDaddy, another program, or",
  "nothing), never that program's name. Each tool the program driving ArtDaddy calls is recorded as described above",
  "for the agent's tools: its name, what it sent and what came back (each cut to the first 2,000 characters), whether",
  "it worked and how long it took;",
].join(" ");

const TOOLS_START = "each tool the agent calls:";
const MCP_START = "when another program drives ArtDaddy over MCP";
/** A clause that says what a program over MCP asks for is not kept: untrue while its calls are stored. */
const DENIES = /never what (?:that|the) program asks/i;

/** The page's words without its markup, so a sentence split by a line or a tag still reads as one. */
const words = (html: string): string =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&[a-z]+;|&#\d+;/gi, " ")
    .replace(/\s+/g, " ");

/** PRIVACY.txt's list items, each without its dash. */
const appItems = (text: string): string[] =>
  text
    .split(/\r?\n/)
    .filter((line) => line.startsWith("- "))
    .map((line) => line.slice(2).trim());

/** The page's list items, each as its words. */
const siteItems = (html: string): string[] =>
  [...html.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)].map((m) => words(m[1]).trim());

const itemOf = (items: string[], start: string): string | undefined =>
  items.find((item) => item.startsWith(start));

/** A length as the documents write it: 2,000. */
const said = (n: number): string => n.toLocaleString("en-US");

beforeEach(() => {
  __resetAgentEvents();
  useAuth.setState({ status: "unlocked", profile: null, hasStoredSession: true });
});

afterEach(() => {
  __resetAgentEvents();
});

describe("the recorded tool calls and the privacy documents", () => {
  it("keeps what a call sent and what came back, for the agent and for a program over MCP, cut to the length both items name", () => {
    const long = "x".repeat(10_000);
    const cuts = (["app", "mcp"] as const).map((surface) => {
      __resetAgentEvents();
      const labels = {
        ...agentEventContext(),
        surface,
        ...(surface === "mcp" ? { mcp_client: "claude_code", mcp_client_name: "claude-code" } : {}),
      };
      createToolTrace("get_transcript", { words: long }, labels, `${surface}-1`).result({
        ok: true,
        words: long,
      });
      const [call] = __bufferedAgentEvents();
      expect(call, `a ${surface} call is recorded`).toMatchObject({ kind: "tool_call", ok: true });
      return { sent: call.args?.length ?? 0, back: call.result?.length ?? 0 };
    });
    // One length for both, for both surfaces: the items name one number.
    const [{ sent }] = cuts;
    expect(sent).toBeGreaterThan(0);
    expect(cuts).toEqual([
      { sent, back: sent },
      { sent, back: sent },
    ]);
    expect(TOOLS_ITEM).toContain(`(each cut to the first ${said(sent)} characters)`);
    expect(MCP_ITEM).toContain(`(each cut to the first ${said(sent)} characters)`);
  });

  it("keeps the agent's reply, up to the length the item names", () => {
    recordAgentOutput("y".repeat(100_000));
    const [reply] = __bufferedAgentEvents();
    expect(reply).toMatchObject({ kind: "agent_output" });
    expect(TOOLS_ITEM).toContain(`(up to ${said(reply.text?.length ?? 0)} characters each)`);
  });

  it("PRIVACY.txt says both items as drafted, every word of them, and nowhere that a program's requests are not kept", () => {
    const text = readFileSync(APP, "utf8");
    const items = appItems(text);
    // Soft, so that one run shows every way the document differs.
    expect
      .soft(itemOf(items, TOOLS_START), "PRIVACY.txt's item on the agent's tool calls")
      .toBe(TOOLS_ITEM);
    expect.soft(itemOf(items, MCP_START), "PRIVACY.txt's item on MCP").toBe(MCP_ITEM);
    expect(text, "PRIVACY.txt must not say a program's requests are not kept").not.toMatch(DENIES);
  });

  describe.skipIf(!NAMED_LANDING && !existsSync(SITE))("the website's privacy page", () => {
    it("says both items as drafted, every word of them, and nowhere that a program's requests are not kept", () => {
      const html = readFileSync(SITE, "utf8");
      const items = siteItems(html);
      expect
        .soft(itemOf(items, TOOLS_START), "the page's item on the agent's tool calls")
        .toBe(TOOLS_ITEM);
      expect.soft(itemOf(items, MCP_START), "the page's item on MCP").toBe(MCP_ITEM);
      expect(words(html), "the page must not say a program's requests are not kept").not.toMatch(
        DENIES,
      );
    });

    it("says both items in the same words as PRIVACY.txt", () => {
      const app = appItems(readFileSync(APP, "utf8"));
      const site = siteItems(readFileSync(SITE, "utf8"));
      for (const start of [TOOLS_START, MCP_START]) {
        expect(itemOf(app, start), `PRIVACY.txt has the item "${start}"`).toBeDefined();
        expect(itemOf(site, start), `the page says "${start}" as PRIVACY.txt does`).toBe(
          itemOf(app, start),
        );
      }
    });
  });
});

// The chat's MCP chip at the default chat width: the app's default window with the chat at its default share. Every
// program in the client's list, announced the way that program announces itself, has its name read WHOLE in the chip,
// on one line, in each of its three states (said hello, has the tool list, used a tool). There is room for the name and
// not for the state's words beside it, so the state is the dot's: a ring until the program has used a tool, filled after.
// The words stay in the button's accessible name and the full name in the hover (art-daddy/backlog#1011). What is
// measured is what the person sees: nothing in the chip cut, the text shown, the dot's fill.
//
//   npm run e2e:ui -- e2e/ui/mcp/chip.spec.ts
import { readFileSync } from "node:fs";

import type { Locator } from "@playwright/test";

import {
  MCP_CLIENTS,
  MCP_CLIENT_NAME_MAX,
  MCP_CLIENT_TITLES,
  type McpClient,
  normalizeMcpClient,
} from "../../../src/mcp/clientName";
import { expect, type Rig, test } from "../auth-and-accounts/lib/rig";

/** The window the app opens at (tauri.conf.json), so "the default width" follows the app if it changes. */
const WINDOW = (
  JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8")) as {
    app: { windows: Array<{ width: number; height: number }> };
  }
).app.windows[0];
test.use({ viewport: { width: WINDOW.width, height: WINDOW.height } });

interface Announcement {
  name?: string;
  version?: string;
}

/** How each program on the list announces itself (MCP's clientInfo), and the name the chip must show for it whole. A
 *  label added to the list without a row here fails the walk below. */
const PROGRAMS: Record<McpClient, { announces: Announcement; shows: string }> = {
  claude_code: { announces: { name: "claude-code", version: "2.0.14" }, shows: "Claude Code" },
  claude_desktop: { announces: { name: "claude-ai", version: "0.1.0" }, shows: "Claude" },
  vscode: { announces: { name: "Visual Studio Code", version: "1.107.0" }, shows: "VS Code" },
  copilot_cli: { announces: { name: "copilot-cli", version: "1.0.0" }, shows: "Copilot CLI" },
  cursor: { announces: { name: "cursor-vscode", version: "1.0.0" }, shows: "Cursor" },
  codex: { announces: { name: "codex-mcp-client", version: "0.5.0" }, shows: "Codex" },
  antigravity: {
    announces: { name: "antigravity-client", version: "1.0.0" },
    shows: "Antigravity",
  },
  windsurf: { announces: { name: "windsurf-client", version: "1.0.0" }, shows: "Windsurf" },
  gemini_cli: {
    announces: { name: "gemini-cli-mcp-client", version: "0.1.0" },
    shows: "Gemini CLI",
  },
  zed: { announces: { name: "zed", version: "0.200.0" }, shows: "Zed" },
  inspector: { announces: { name: "mcp-inspector", version: "0.16.0" }, shows: "Inspector" },
  // A program with no label of its own is shown under the name it announced.
  other: { announces: { name: "goose", version: "1.0.0" }, shows: "goose" },
  unknown: { announces: {}, shows: "An agent" },
};

/** The desktop side with the server on, the way Rust answers: no port is opened. */
function serverOn(qa: Rig): void {
  qa.native("mcp_start", () => ({ running: true, port: 19787 }));
  qa.native("mcp_stop", () => ({ running: false, port: 19787 }));
  qa.native("mcp_status", () => ({ running: true, port: 19787 }));
  qa.native("mcp_reply", () => null);
}

/** An outside program's MCP request, raised as Rust raises it, answered where Rust reads the answer. */
async function ask(
  qa: Rig,
  id: number,
  method: string,
  client: Announcement,
  params: Record<string, unknown> = {},
): Promise<void> {
  await qa.emit("artdaddy://mcp-request", { id, method, params, client });
  await expect
    .poll(() => qa.callsOf("mcp_reply").some((r) => r.id === id), { timeout: 30_000 })
    .toBe(true);
}
/** A free tool that changes nothing. */
const useATool = (qa: Rig, id: number, client: Announcement) =>
  ask(qa, id, "tools/call", client, { name: "manage_project", arguments: { action: "current" } });

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A project open with the chat at its default width, and the chip (still the invitation) with its one-line height. */
async function openChip(qa: Rig): Promise<{ chip: Locator; oneLine: number }> {
  serverOn(qa);
  await qa.openToMenu();
  await qa.newProject("sweep_qa_mcp chip width");
  const invite = qa.page.getByRole("button", { name: "Connect your own agent/MCP" });
  await expect(invite).toBeVisible({ timeout: 30_000 });
  // The same element whatever it comes to say, so it is found by position and not by its words.
  await invite.evaluate((el) => el.setAttribute("data-qa-chip", ""));
  const chip = qa.page.locator("[data-qa-chip]");
  return { chip, oneLine: (await chip.boundingBox())!.height };
}

interface Seen {
  /** The chip's words as they read on screen, a space between its pieces. */
  text: string;
  /** The words of every piece that is cut (its text wider than its box). */
  cut: string[];
  height: number;
  /** The dot: whether it is filled, and whether it has a ring. */
  filled: boolean;
  ring: boolean;
}

const look = (chip: Locator): Promise<Seen> =>
  chip.evaluate((el) => {
    const all = [el, ...Array.from(el.querySelectorAll<HTMLElement>("*"))];
    const pieces = all.filter((e) => e.children.length === 0 && (e.textContent ?? "").trim());
    const dot = el.firstElementChild as HTMLElement;
    const style = getComputedStyle(dot);
    const opaque = (color: string) => !/^rgba\(.*,\s*0\)$|^transparent$/.test(color);
    return {
      text: pieces.map((e) => (e.textContent ?? "").trim()).join(" "),
      cut: all.filter((e) => e.scrollWidth > e.clientWidth).map((e) => e.textContent ?? ""),
      height: el.getBoundingClientRect().height,
      filled: opaque(style.backgroundColor),
      ring: parseFloat(style.borderTopWidth) > 0 && opaque(style.borderTopColor),
    };
  });

/** The name reads whole on one line, and the dot says whether a tool has been used. */
async function readsWhole(
  chip: Locator,
  oneLine: number,
  shows: string,
  used: boolean,
  where: string,
): Promise<void> {
  const seen = await look(chip);
  expect.soft(seen.cut, `${where}: nothing in the chip is cut ("${seen.text}")`).toEqual([]);
  expect.soft(seen.text, `${where}: the chip shows the name`).toBe(shows);
  expect.soft(seen.height, `${where}: one line`).toBeLessThanOrEqual(oneLine);
  expect
    .soft(
      { filled: seen.filled, ring: seen.ring },
      `${where}: the dot is ${used ? "filled" : "a ring"}`,
    )
    .toEqual(used ? { filled: true, ring: false } : { filled: false, ring: true });
}

test.describe("the chat's MCP chip at the default chat width", () => {
  // Each case opens a project and walks it through three states: about 10 s, but 72 s once on a loaded machine.
  test.describe.configure({ timeout: 150_000 });

  for (const client of MCP_CLIENTS) {
    test(`${client}: its name reads whole on one line in every state`, async ({ qa }) => {
      const program = PROGRAMS[client];
      expect(program, `a row in PROGRAMS for "${client}"`).toBeDefined();
      expect(normalizeMcpClient(program.announces.name), "the sample announces this label").toBe(
        client,
      );
      const title = client === "other" ? program.announces.name! : MCP_CLIENT_TITLES[client];
      const { chip, oneLine } = await openChip(qa);

      await qa.emit("artdaddy://mcp-session", { client: program.announces });
      await expect(chip).toHaveAccessibleName(`${title}: connected`);
      await readsWhole(chip, oneLine, program.shows, false, "said hello");

      await ask(qa, 1, "tools/list", program.announces);
      await expect(chip).toHaveAccessibleName(`${title}: no tool used yet`);
      await readsWhole(chip, oneLine, program.shows, false, "has the tool list");

      await useATool(qa, 2, program.announces);
      await expect(chip).toHaveAccessibleName(`Connected: ${title}`);
      await readsWhole(chip, oneLine, program.shows, true, "used a tool");
      await expect(chip).toHaveAttribute("title", new RegExp(`^${escaped(title)} used a tool`));
    });
  }

  test("a second program is counted after the name, and the count is not what gets cut", async ({
    qa,
  }) => {
    const { chip, oneLine } = await openChip(qa);
    const claude = PROGRAMS.claude_code.announces;
    const codex = PROGRAMS.codex.announces;
    await qa.emit("artdaddy://mcp-session", { client: claude });
    await useATool(qa, 1, claude);
    await qa.emit("artdaddy://mcp-session", { client: codex });
    await useATool(qa, 2, codex);
    await expect(chip).toHaveAccessibleName("Connected: Codex +1");
    await readsWhole(chip, oneLine, "Codex +1", true, "two programs used a tool");
  });

  test("a name longer than the chip: one line, the ring still there, the whole name in the hover and the accessible name", async ({
    qa,
  }) => {
    const name = "the-agent-with-a-name-as-long-as-allowed-and-more".slice(0, MCP_CLIENT_NAME_MAX);
    expect(normalizeMcpClient(name)).toBe("other");
    const { chip, oneLine } = await openChip(qa);
    await qa.emit("artdaddy://mcp-session", { client: { name, version: "1.0" } });
    await expect(chip).toHaveAccessibleName(`${name}: connected`);
    await expect(chip).toHaveAttribute("title", new RegExp(`^${escaped(name)} connected`));
    const seen = await look(chip);
    expect(seen.height).toBeLessThanOrEqual(oneLine);
    expect({ filled: seen.filled, ring: seen.ring }).toEqual({ filled: false, ring: true });
    // The context ring beside the chip is not pushed out of the chat.
    const row = await chip.evaluate((el) => {
      const ring = el.parentElement!.lastElementChild!.getBoundingClientRect();
      const box = el.parentElement!.getBoundingClientRect();
      return { ringRight: ring.right, rowRight: box.right };
    });
    expect(row.ringRight).toBeLessThanOrEqual(row.rowRight + 0.5);
  });
});

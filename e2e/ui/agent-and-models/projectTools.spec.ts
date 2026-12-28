// #338: the one project tool (manage_project), in the app and over MCP, and a chat saved by 0.32.2
// that called the old project tools (fixtures/projects/chat-0.32.2-project-tools).
import { promises as fsp } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { addTitle } from "./fixtures/replies/addTitle";
import { plainText } from "./fixtures/replies/plainText";
import { expect, test, type AgentRig } from "./lib/qa";
import { callTools, type Round } from "./lib/reply";

const SAVED = fileURLToPath(
  new URL("./fixtures/projects/chat-0.32.2-project-tools", import.meta.url),
);

type Told = Round["toolResults"][number];
type Entry = { id: string; name: string };
type Call = [name: string, args: (told: Told[]) => Record<string, unknown>];

const dataDir = (qa: AgentRig) => path.join(qa.shell.root, "data", "ArtDaddy");

async function listed(qa: AgentRig): Promise<Entry[]> {
  const text = await fsp.readFile(path.join(dataDir(qa), "projects.json"), "utf8");
  return (JSON.parse(text) as { projects: Entry[] }).projects.map(({ id, name }) => ({ id, name }));
}

const folders = async (qa: AgentRig) =>
  (await fsp.readdir(path.join(dataDir(qa), "projects"))).sort();

/** One tool call per round, each made after the last one's answer, then the closing words. */
function callInTurn(qa: AgentRig, calls: Call[], done: string): Told[] {
  const told: Told[] = [];
  qa.server.script(
    ...calls.map(([name, args]) => (round: Round) => {
      told.push(...round.toolResults);
      return callTools([{ name, arguments: args(told) }]);
    }),
    (round: Round) => {
      told.push(...round.toolResults);
      return plainText(done);
    },
  );
  return told;
}

async function run(qa: AgentRig, words: string, done: string): Promise<void> {
  await qa.send(words);
  await expect(qa.reply(done)).toBeVisible({ timeout: 90_000 });
  await qa.idle();
}

test.describe("#338: the project tool", () => {
  test.setTimeout(240_000);

  test("in the app the agent lists, creates, renames, copies, opens and names projects and the screen never moves", async ({
    qa,
  }) => {
    const id = await qa.openProject("sweep_qa338_app");
    const url = qa.page.url();
    const told = callInTurn(
      qa,
      [
        ["manage_project", () => ({ action: "list" })],
        ["manage_project", () => ({ action: "create", name: "sweep_qa338_made", aspect: "16:9" })],
        [
          "manage_project",
          (t) => ({
            action: "rename",
            project_id: t.at(-1)!.result.id,
            name: "sweep_qa338_renamed",
          }),
        ],
        ["manage_project", () => ({ action: "duplicate" })],
        ["manage_project", (t) => ({ action: "open", project_id: t[1].result.id })],
        ["manage_project", () => ({ action: "current" })],
      ],
      "Your projects are sorted.",
    );
    await run(qa, "Sort my projects out", "Your projects are sorted.");
    console.log(`[qa338] in-app results ${JSON.stringify(told.map((t) => t.result))}`);
    expect(qa.page.url(), "the screen never switched").toBe(url);
    expect(told.map((t) => t.result.ok)).toEqual([true, true, true, true, true, true]);
    expect(told[0].result.projects).toEqual(
      expect.arrayContaining([expect.objectContaining({ id, name: "sweep_qa338_app" })]),
    );
    expect(told[5].result).toMatchObject({ project_id: id, name: "sweep_qa338_app" });
    const made = String(told[1].result.id);
    const copy = String(told[3].result.id);
    expect(await listed(qa)).toEqual(
      expect.arrayContaining([
        { id, name: "sweep_qa338_app" },
        { id: made, name: "sweep_qa338_renamed" },
        { id: copy, name: "sweep_qa338_app copy" },
      ]),
    );
    const canvas = (
      (await qa.shell.readProjectJson<{
        settings?: { canvas?: { width: number; height: number } };
      }>(made, "internals/project.json")) ?? {}
    ).settings?.canvas;
    expect(canvas!.width, "16:9 is wide").toBeGreaterThan(canvas!.height);
    // The person sees both in File > Open Project.
    await qa.page.getByRole("button", { name: "File", exact: true }).click();
    await qa.page
      .getByRole("button", { name: /Open Project/i })
      .first()
      .click();
    for (const name of ["sweep_qa338_renamed", "sweep_qa338_app copy"])
      await expect(qa.page.getByRole("button", { name, exact: true })).toBeVisible();
  });

  test("a copy that cannot take the newest edits is not made, and the person is told", async ({
    qa,
  }) => {
    const id = await qa.openProject("sweep_qa338_dup");
    qa.server.script(addTitle(), plainText("Title added."));
    await run(qa, "Add a title", "Title added.");
    const before = { list: await listed(qa), folders: await folders(qa) };
    const refused: string[] = [];
    const real = qa.shell.handle.bind(qa.shell);
    qa.shell.handle = async (cmd: string, json: string) => {
      // The app's remove_file takes a folder with what it holds (lib.rs remove_path); the shell's does not.
      if (cmd === "remove_file") {
        const { path: target, fileOnly } = JSON.parse(json) as { path: string; fileOnly?: boolean };
        if (!fileOnly) {
          await fsp.rm(qa.shell.real(target), { recursive: true, force: true });
          return JSON.stringify({ ok: true, value: null });
        }
      }
      if (cmd === "plugin:fs|write_text_file" || cmd === "plugin:fs|write_file") {
        const headers = (JSON.parse(json) as { __headers?: { path?: string } }).__headers;
        const target = decodeURIComponent(headers?.path ?? "").replace(/\\/g, "/");
        if (
          /internals\/timeline(\.tmp-\w+)?\.json$/.test(target) &&
          !target.includes(`/projects/${id}/`)
        ) {
          refused.push(target);
          return JSON.stringify({
            ok: false,
            error: "There is not enough space on the disk. (os error 112)",
          });
        }
      }
      return real(cmd, json);
    };
    const told = callInTurn(
      qa,
      [["manage_project", () => ({ action: "duplicate" })]],
      "I could not copy it: the disk is full.",
    );
    await run(qa, "Back this up", "I could not copy it: the disk is full.");
    console.log(`[qa338] failed copy result ${JSON.stringify(told[0]?.result)} refused=${refused}`);
    const chat = await qa.pane.innerText();
    console.log(`[qa338] failed copy chat ${JSON.stringify(chat.slice(-600))}`);
    expect(refused.length, "the write of the newest edits was refused").toBeGreaterThan(0);
    expect(told[0].result.ok).toBe(false);
    expect(String(told[0].result.error)).toMatch(/no copy was made/);
    expect(await listed(qa)).toEqual(before.list);
    expect(await folders(qa)).toEqual(before.folders);
  });

  test("over MCP open and create switch, current names the open project after a restart, and bad calls are refused", async ({
    qa,
  }) => {
    const replies: Array<{ id: number; payload: Record<string, unknown> }> = [];
    const real = qa.shell.handle.bind(qa.shell);
    qa.shell.handle = async (cmd: string, json: string) => {
      if (cmd === "mcp_reply") replies.push(JSON.parse(json));
      return real(cmd, json);
    };
    let n = 0;
    const ask = async (method: string, params: Record<string, unknown>) => {
      const id = ++n;
      await qa.page.evaluate(
        (request) =>
          (
            window as unknown as { __qaShell: { emit(e: string, p: unknown): void } }
          ).__qaShell.emit("artdaddy://mcp-request", request),
        { id, method, params, client: { name: "claude-code", version: "2.0.14" } },
      );
      await expect.poll(() => replies.some((r) => r.id === id), { timeout: 60_000 }).toBe(true);
      const payload = replies.find((r) => r.id === id)!.payload as {
        content?: Array<{ type: string; text?: string }>;
        isError?: boolean;
      };
      const text = payload.content?.find((c) => c.type === "text")?.text ?? JSON.stringify(payload);
      console.log(
        `[qa338] mcp ${method} ${JSON.stringify(params).slice(0, 120)} -> ${text.slice(0, 300)}`,
      );
      return { text, isError: payload.isError === true };
    };
    const tool = (args: Record<string, unknown>, name = "manage_project") =>
      ask("tools/call", { name, arguments: args });

    const a = await qa.openProject("sweep_qa338_mcp_a");
    const names = (await ask("tools/list", {})).text;
    expect(names).toContain('"manage_project"');
    for (const old of [
      "list_projects",
      "new_project",
      "open_project",
      "rename_project",
      "duplicate_project",
    ])
      expect(names).not.toContain(`"${old}"`);

    const made = await tool({ action: "create", name: "sweep_qa338_mcp_b", aspect: "16:9" });
    expect(made.isError).toBe(false);
    await expect.poll(() => qa.projectId(), { timeout: 30_000 }).not.toBe(a);
    const b = qa.projectId();
    expect((await listed(qa)).find((p) => p.id === b)?.name).toBe("sweep_qa338_mcp_b");

    expect((await tool({ action: "open", project_id: a })).isError).toBe(false);
    await expect.poll(() => qa.projectId(), { timeout: 30_000 }).toBe(a);
    expect((await tool({ action: "open", id: b })).isError).toBe(false);
    await expect.poll(() => qa.projectId(), { timeout: 30_000 }).toBe(b);

    // Restart: the app opens on its start screen. What current says there is logged, not asserted: none until
    // the project list has loaded, the last project after (art-daddy/backlog#159).
    await qa.open();
    const first = (await tool({ action: "current" })).text;
    const list = (await tool({ action: "list" })).text;
    for (const id of [a, b]) expect(list).toContain(id);
    const second = (await tool({ action: "current" })).text;
    console.log(`[qa338] after restart current=${first} | after list current=${second}`);
    expect((await tool({ action: "open", project_id: a })).isError).toBe(false);
    await expect.poll(() => qa.projectId(), { timeout: 30_000 }).toBe(a);
    let current = (await tool({ action: "current" })).text;
    expect(current).toContain(a);
    expect(current).toContain("sweep_qa338_mcp_a");
    // Restart again, and open the other one from the File menu: current follows.
    await qa.reopen("sweep_qa338_mcp_b");
    current = (await tool({ action: "current" })).text;
    expect(current).toContain(b);
    expect(current).toContain("sweep_qa338_mcp_b");

    const before = { list: await listed(qa), url: qa.page.url() };
    for (const args of [
      { action: "open", project_id: "no-such-project" },
      { action: "open", project_id: "..\\..\\elsewhere" },
      { action: "list", colour: "red" },
      { action: "create", name: "sweep_qa338_bad", aspect: "5:4" },
      { action: "create" },
      { action: "rename" },
      { action: "delete", project_id: b },
    ]) {
      const answer = await tool(args);
      expect.soft(answer.isError, JSON.stringify(args)).toBe(true);
    }
    const old = await tool({}, "list_projects");
    expect(old.isError).toBe(true);
    expect(old.text).toContain("manage_project");
    expect({ list: await listed(qa), url: qa.page.url() }).toEqual(before);

    const renamed = await tool({ action: "rename", project_id: b, name: "sweep_qa338_mcp_b2" });
    expect(renamed.isError).toBe(false);
    const copied = await tool({ action: "duplicate", project_id: b });
    expect(copied.isError).toBe(false);
    expect((await listed(qa)).map((p) => p.name)).toEqual(
      expect.arrayContaining(["sweep_qa338_mcp_b2", "sweep_qa338_mcp_b2 copy"]),
    );
    expect(qa.page.url(), "rename and duplicate do not switch").toBe(before.url);
  });

  test("a chat saved by 0.32.2 with the old project tools opens; the old names do nothing and say what to call", async ({
    qa,
  }) => {
    // Saved by 0.32.2: the chat's own project folder, and the app's project list. The list's other two
    // projects (the copy and the side idea) have no folder here, so the app does not show them.
    const registry = JSON.parse(await fsp.readFile(path.join(SAVED, "registry.json"), "utf8")) as {
      activeProjectId: string;
    };
    await fsp.cp(
      path.join(SAVED, "internals"),
      path.join(dataDir(qa), "projects", registry.activeProjectId, "internals"),
      { recursive: true },
    );
    await fsp.copyFile(path.join(SAVED, "registry.json"), path.join(dataDir(qa), "projects.json"));
    const id = await qa.reopen("sweep_qa338_old_chat");
    expect(id).toBe(registry.activeProjectId);
    await expect(qa.reply("Listed, renamed, copied and made a new project.")).toBeVisible();
    await expect(qa.pane.getByText("Back this project up and start a side idea")).toBeVisible();
    console.log(
      `[qa338] old chat as drawn ${JSON.stringify((await qa.pane.innerText()).slice(0, 900))}`,
    );
    const before = { list: await listed(qa), url: qa.page.url() };
    const told = callInTurn(
      qa,
      [
        ["list_projects", () => ({})],
        ["rename_project", () => ({ name: "sweep_qa338_renamed_again" })],
        ["duplicate_project", () => ({ name: "sweep_qa338_copy_again" })],
        ["open_project", () => ({ project: id })],
        ["new_project", () => ({ name: "sweep_qa338_new_again", aspect_ratio: "9:16" })],
      ],
      "Those names are gone.",
    );
    await run(qa, "Do it all again", "Those names are gone.");
    for (const t of told) console.log(`[qa338] old name ${t.name} -> ${JSON.stringify(t.result)}`);
    expect(told).toHaveLength(5);
    for (const t of told) {
      expect.soft(t.result.ok, t.name).toBe(false);
      expect
        .soft(String(t.result.error), t.name)
        .toMatch(new RegExp(`^${t.name} was replaced: call manage_project with action`));
    }
    expect({ list: await listed(qa), url: qa.page.url() }).toEqual(before);
  });
});

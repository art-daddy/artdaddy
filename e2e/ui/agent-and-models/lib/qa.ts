// The agent lane's test fixture: every test gets its own fake ArtDaddy server (fakeServer.ts), its
// own QA shell with an empty disk (qaShell.ts), and a page wired to both before it loads. The
// helpers drive the app the way a person does (menus, the composer, buttons) and read back what
// it SAVED, from the shell's disk.
//
//   import { test, expect } from "./lib/qa";
//   test("...", async ({ qa }) => {
//     qa.server.script(plainText("Hello."));
//     await qa.openProject();
//     await qa.send("hi");
//     await expect(qa.reply("Hello.")).toBeVisible();
//   });
//
// When a test ends, the requests the server saw and the commands the shell answered are attached
// to its report, and a model round that came with no reply scripted fails it: an extra round the
// app sent (a duplicate after a failure, a retry nobody asked for) cannot pass unnoticed. So does a
// request to a route the fake server does not model (fakeServer.ts), and a path on the shell's disk
// that Windows could not open (qaHome.ts).
import { readFileSync } from "node:fs";

import { test as base, expect, type Locator, type Page, type TestInfo } from "@playwright/test";

import { openApp, testStarted } from "./appReady";
import { FakeArtDaddy } from "./fakeServer";
import { claimQaHome, watchPaths } from "./qaHome";
import { QaShell } from "./qaShell";

/** What a saved transcript (`internals/transcript.json`) holds, as far as these tests read it. */
export interface SavedTranscript {
  requests?: Array<{
    message?: { text?: string };
    response?: Array<Record<string, unknown>>;
    [k: string]: unknown;
  }>;
  [k: string]: unknown;
}

export interface SavedTimeline {
  tracks?: Array<{ id?: string; kind?: string; clips?: Array<Record<string, unknown>> }>;
  [k: string]: unknown;
}

const APP_VERSION = (JSON.parse(readFileSync("package.json", "utf8")) as { version: string })
  .version;

/** The known bug each test marked with `knownBug` fails with, by test. */
const knownBugs = new WeakMap<TestInfo, { issue: string; shows: RegExp }>();
/** The colour codes Playwright puts in an assertion's message. */
const COLOUR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

/** Mark this test as failing until a known bug is fixed (Playwright's `test.fail`), and say how the bug
 *  shows: `shows` must match every error the test fails with. A failure that does not match (a timeout,
 *  a broken fixture, a wait that raced) then reports as the failure it is, instead of passing as "the bug
 *  is still there"; and the day the bug is fixed the test passes, which Playwright reports as a failure
 *  until the mark is removed with the fix. */
export function knownBug(issue: string, shows: RegExp): void {
  const info = test.info();
  knownBugs.set(info, { issue, shows });
  info.annotations.push({ type: "known bug", description: `${issue}; fails with ${shows}` });
  test.fail(true, issue);
}

/** A known-bug test that ended any other way than its bug shows is a real failure: say so. `extra` are
 *  errors the fixture is about to raise itself. */
function checkKnownBug(info: TestInfo, extra: Error[]): void {
  const bug = knownBugs.get(info);
  if (!bug || info.expectedStatus !== "failed") return;
  const plain = (s: string): string => s.replace(COLOUR, "");
  const messages = [
    ...info.errors.map((e) => plain(e.message ?? e.value ?? "")),
    ...extra.map((e) => e.message),
  ];
  const other = messages.filter((m) => !bug.shows.test(m));
  const asTheBugShows = info.status === "failed" && messages.length > 0 && other.length === 0;
  // Passed with nothing else wrong: the bug is fixed, and Playwright reports that itself.
  if (asTheBugShows || (info.status === "passed" && extra.length === 0)) return;
  info.expectedStatus = "passed";
  throw new Error(
    `marked as failing because of ${bug.issue} (an error matching ${bug.shows}), but it ended ` +
      `another way (${info.status}): ${(other[0] ?? "no error matched").slice(0, 400)}`,
  );
}

export class AgentRig {
  constructor(
    readonly page: Page,
    readonly server: FakeArtDaddy,
    readonly shell: QaShell,
    readonly info: TestInfo,
  ) {}

  get composer(): Locator {
    return this.page.getByPlaceholder("Message the editor…");
  }

  get sendButton(): Locator {
    return this.page.getByRole("button", { name: "Send", exact: true });
  }

  get stopButton(): Locator {
    return this.page.getByRole("button", { name: "⏹ Stop" });
  }

  /** The assistant pane (its transcript, composer and controls). */
  get pane(): Locator {
    return this.page.getByRole("region", { name: "Assistant" });
  }

  /** Text the assistant shows anywhere in its pane. */
  reply(text: string | RegExp): Locator {
    return this.pane.getByText(text);
  }

  // The message box's controls (the owner's design of 11 Dec 2026): the model and the "Effort ·
  // Window" button inside the box, the permission mode and the context ring under it. Each opens a
  // menu or a panel above it that covers part of the box, Send included: the helpers close what they
  // open.

  /** The model picker: a button that names the model ("Model: GPT-6 Luna"). */
  get modelButton(): Locator {
    return this.pane.getByRole("button", { name: /^Model: / });
  }

  /** The "Effort · Window" button beside it ("Effort and context size: Medium · 272K"). */
  get effortButton(): Locator {
    return this.pane.getByRole("button", { name: /^Effort and context size: / });
  }

  /** The permission mode under the box ("Permissions: Ask"). */
  get modeButton(): Locator {
    return this.pane.getByRole("button", { name: /^Permissions: / });
  }

  /** The effort and context size panel, while it is open. */
  get effortPanel(): Locator {
    return this.pane.getByRole("dialog", { name: "Effort and context size", exact: true });
  }

  /** One effort in the panel's Effort row ("None", "Low", "Medium", "High", "Extra high"). */
  effortChoice(label: string): Locator {
    return this.effortPanel
      .getByRole("radiogroup", { name: "Effort", exact: true })
      .getByRole("radio", { name: label, exact: true });
  }

  /** Open the model menu (unless it is open) and return it. */
  async openModelMenu(): Promise<Locator> {
    return this.openMenu(this.modelButton, "Model");
  }

  /** Choose a model by the name the menu shows ("GPT-6.1 Sol"): the menu closes, and the button
   *  names it. */
  async pickModel(label: string): Promise<void> {
    const menu = await this.openModelMenu();
    await menu.getByRole("menuitemradio", { name: label, exact: true }).click();
    await expect(menu).toHaveCount(0);
    await expect(this.modelButton).toHaveAccessibleName(`Model: ${label}`);
  }

  /** Choose a permission mode by its name ("Ask", "Auto"): the menu closes, and the button names it. */
  async pickMode(label: string): Promise<void> {
    const menu = await this.openMenu(this.modeButton, "Permissions");
    await menu.getByRole("menuitemradio", { name: label, exact: true }).click();
    await expect(menu).toHaveCount(0);
    await expect(this.modeButton).toHaveAccessibleName(`Permissions: ${label}`);
  }

  /** Open the effort and context size panel (unless it is open) and return it. */
  async openEffortPanel(): Promise<Locator> {
    if (!(await this.effortPanel.isVisible())) await this.effortButton.click();
    await expect(this.effortPanel).toBeVisible();
    return this.effortPanel;
  }

  /** Close the effort panel with Escape. */
  async closeEffortPanel(): Promise<void> {
    await this.page.keyboard.press("Escape");
    await expect(this.effortPanel).toHaveCount(0);
  }

  /** Choose an effort in the panel ("High"), then close the panel: the button names the effort. */
  async pickEffort(label: string): Promise<void> {
    await this.openEffortPanel();
    await this.effortChoice(label).click();
    await expect(this.effortChoice(label)).toBeChecked();
    await this.closeEffortPanel();
    await expect(this.effortButton).toHaveAccessibleName(
      new RegExp(`^Effort and context size: ${escapeRegExp(label)} · `),
    );
  }

  /** The context ring ("Context window: about 120K of 272K used (44%)"); it shows the percent. */
  get contextRing(): Locator {
    return this.pane.getByRole("button", { name: /^Context window: / });
  }

  /** The ring's details, while they are open. */
  get contextDetails(): Locator {
    return this.pane.getByRole("dialog", { name: "Context window", exact: true });
  }

  /** What the open details say this chat has used, in credits ("1.6"; "—" when it is not known). */
  get chatCredits(): Locator {
    return this.contextDetails
      .getByText("Credits used by this chat", { exact: true })
      .locator("xpath=following-sibling::*[1]");
  }

  /** Open the ring's details with a click (unless they are open) and return them. */
  async openContextRing(): Promise<Locator> {
    if (!(await this.contextDetails.isVisible())) await this.contextRing.click();
    await expect(this.contextDetails).toBeVisible();
    return this.contextDetails;
  }

  /** Close the ring's details with Escape. */
  async closeContextRing(): Promise<void> {
    await this.page.keyboard.press("Escape");
    await expect(this.contextDetails).toHaveCount(0);
  }

  /** The turn of the message `text` in the chat: the message, its Restore Checkpoint and the reply under it (every
   *  message sent with a project open has a checkpoint). */
  turnOf(text: string): Locator {
    return this.pane
      .getByText(text, { exact: true })
      .locator("xpath=ancestor::div[.//button[contains(., 'Restore Checkpoint')]][1]");
  }

  /** The "⟲ Restore Checkpoint" above the message `text` in the chat. */
  checkpointOf(text: string): Locator {
    return this.turnOf(text).getByRole("button", { name: "Restore Checkpoint" });
  }

  /** "Undo restore", in the bar above the box from a Restore Checkpoint until the next message. */
  get undoRestoreButton(): Locator {
    return this.pane.getByRole("button", { name: "Undo restore", exact: true });
  }

  /** Go back to before the message `text` with its Restore Checkpoint, as a person does, and wait until
   *  the chat offers Undo restore: the timeline has been put back by then. */
  async restoreCheckpoint(text: string): Promise<void> {
    await this.checkpointOf(text).click();
    await expect(this.undoRestoreButton).toBeVisible({ timeout: 15_000 });
  }

  /** Undo the last Restore Checkpoint from the bar above the box, and wait until the bar has gone. */
  async undoRestore(): Promise<void> {
    await this.undoRestoreButton.click();
    await expect(this.undoRestoreButton).toHaveCount(0, { timeout: 15_000 });
  }

  /** Open a message-box menu named `name` with its button (unless it is open) and return it. */
  private async openMenu(button: Locator, name: string): Promise<Locator> {
    const menu = this.pane.getByRole("menu", { name, exact: true });
    if (!(await menu.isVisible())) await button.click();
    await expect(menu).toBeVisible();
    return menu;
  }

  /** The id of the open project, from the route (`/p/<id>`). */
  projectId(): string {
    const m = /\/p\/([^/?#]+)/.exec(this.page.url());
    if (!m) throw new Error(`no project is open (at ${this.page.url()})`);
    return decodeURIComponent(m[1]);
  }

  /** Start the app and wait until the editor is up (appReady.ts). A cold dev server transforms for a while. */
  async open(): Promise<void> {
    await openApp(this.page, "/", "editor");
  }

  /** File > New Project, as a person does it, then wait for the new project's assistant to be ready. `aspect` is the dialog's
   *  Aspect ("9:16"); without it the project is Auto. */
  async newProject(name = "sweep_qa_agent", aspect?: string): Promise<string> {
    // With a project open, the app closes it before it goes to the new one. Until then the address and the enabled
    // box are the old project's, so wait for a new address and for the old box to go (art-daddy/backlog#614).
    const from = this.page.url();
    const closing = await this.composer.elementHandles();
    await this.page.getByRole("button", { name: "File", exact: true }).click();
    await this.page
      .getByRole("button", { name: /New Project/i })
      .first()
      .click();
    await this.page.getByPlaceholder("Project name…").fill(name);
    // The dialog's: the start screen behind it has an Aspect box of its own.
    if (aspect) await this.page.locator('select[aria-label="Aspect"]').selectOption(aspect);
    await this.page.getByRole("button", { name: /^Create$/ }).click();
    await this.page.waitForURL((url) => /\/p\//.test(url.href) && url.href !== from, {
      timeout: 30_000,
    });
    for (const box of closing) await box.waitForElementState("hidden", { timeout: 30_000 });
    await expect(this.composer).toBeEnabled({ timeout: 30_000 });
    return this.projectId();
  }

  /** Start the app and make a fresh project. */
  async openProject(name?: string): Promise<string> {
    await this.open();
    return this.newProject(name);
  }

  /** Quit and start the app again, then open `name` from File > Open Project, as a person
   *  coming back to their work does. Returns the id the route shows. */
  async reopen(name = "sweep_qa_agent"): Promise<string> {
    await this.open();
    await this.page.getByRole("button", { name: "File", exact: true }).click();
    await this.page
      .getByRole("button", { name: /Open Project/i })
      .first()
      .click();
    await this.page.getByRole("button", { name, exact: true }).click();
    await this.page.waitForURL(/\/p\//, { timeout: 30_000 });
    await expect(this.composer).toBeEnabled({ timeout: 30_000 });
    return this.projectId();
  }

  /** A clip as the timeline draws it. */
  timelineClip(clipId: string): Locator {
    return this.page.locator(`[data-clip-id="${clipId}"]`);
  }

  /** The note at the head of each turn the app started by itself ("an image ready"). ChatView.tsx puts it in the
   *  middle of the chat and a person's message on the right; the other thing in the middle, Restore Checkpoint, is a
   *  button. */
  private get ownTurnNotes(): Locator {
    return this.pane.locator(".group > .justify-center > div");
  }

  /** Type into the composer and press Send.
   *
   *  When the app starts a turn of its own between the press and the release, the press is lost: Send is Stop by then,
   *  and the text stays in the box (art-daddy/backlog#1254). As a person would, wait for that turn to end and press
   *  again, once. Take the second press out with that bug. A press lost for any other reason stays lost: the app
   *  empties the box at once when it takes one (ChatView.tsx, onSend), so nothing here waits to find out. */
  async send(text: string): Promise<void> {
    const kept = async () => (await this.composer.inputValue()) === text;
    await this.composer.fill(text);
    const notes = await this.ownTurnNotes.count();
    await this.sendButton.click();
    if (!(await kept()) || (await this.ownTurnNotes.count()) <= notes) return;
    await this.idle();
    if (await kept()) await this.sendButton.click();
  }

  /** Attach a file with the paperclip, as a person does: the button opens the OS file dialog
   *  (answered by the shell with a copy of `fixture`), and the file comes in by reference. */
  async attach(fixture: string): Promise<void> {
    const page = await this.shell.addMedia(fixture);
    this.shell.pickFiles([page]);
    await this.page.getByTitle("Attach", { exact: true }).click();
    const name = page.split("/").pop()!;
    await expect(this.pane.getByText(name, { exact: true })).toBeVisible({ timeout: 20_000 });
  }

  /** The library's assets as saved (`internals/library.json`). */
  async savedAssets(id = this.projectId()): Promise<Array<Record<string, unknown>>> {
    const lib = (await this.savedLibrary(id)) as { clips?: Array<Record<string, unknown>> } | null;
    return lib?.clips ?? [];
  }

  /** Wait until no turn is running (the Send button is back). */
  async idle(timeout = 30_000): Promise<void> {
    await expect(this.stopButton).toHaveCount(0, { timeout });
  }

  /** From now on, note every line the assistant's status shows ("Thinking…", "Reconnecting…"),
   *  however briefly: a one-second line can fall between two polls of an assertion. */
  async watchStatus(): Promise<void> {
    await this.page.evaluate(() => {
      const w = window as unknown as { __qaStatuses?: string[] };
      const seen: string[] = [];
      w.__qaStatuses = seen;
      const note = () => {
        for (const el of document.querySelectorAll(
          'section[aria-label="Assistant"] [role="status"]',
        )) {
          const text = (el.textContent ?? "").trim();
          if (text && seen[seen.length - 1] !== text) seen.push(text);
        }
      };
      new MutationObserver(note).observe(document.body, {
        subtree: true,
        childList: true,
        characterData: true,
      });
      note();
    });
  }

  /** The status lines noted since `watchStatus()`, in order. */
  async statusesSeen(): Promise<string[]> {
    return this.page.evaluate(
      () => (window as unknown as { __qaStatuses?: string[] }).__qaStatuses ?? [],
    );
  }

  /** From now on, note each length the assistant's answer starting with `prefix` has on screen, so a
   *  test can tell an answer that formed word by word from one that appeared whole. */
  async watchAnswer(prefix: string): Promise<void> {
    await this.page.evaluate((start) => {
      const w = window as unknown as { __qaLengths?: number[] };
      const lengths: number[] = [];
      w.__qaLengths = lengths;
      const note = () => {
        for (const el of document.querySelectorAll('section[aria-label="Assistant"] div')) {
          if (el.children.length) continue;
          const text = el.textContent ?? "";
          if (text.startsWith(start) && lengths[lengths.length - 1] !== text.length)
            lengths.push(text.length);
        }
      };
      new MutationObserver(note).observe(document.body, {
        subtree: true,
        childList: true,
        characterData: true,
      });
    }, prefix);
  }

  /** The lengths noted since `watchAnswer()`, in order. */
  async answerLengths(): Promise<number[]> {
    return this.page.evaluate(
      () => (window as unknown as { __qaLengths?: number[] }).__qaLengths ?? [],
    );
  }

  async savedTimeline(id = this.projectId()): Promise<SavedTimeline | null> {
    return this.shell.readProjectJson<SavedTimeline>(id, "internals/timeline.json");
  }

  async savedTranscript(id = this.projectId()): Promise<SavedTranscript | null> {
    return this.shell.readProjectJson<SavedTranscript>(id, "internals/transcript.json");
  }

  async savedLibrary(id = this.projectId()): Promise<Record<string, unknown> | null> {
    return this.shell.readProjectJson(id, "internals/library.json");
  }

  /** The saved transcript as one string, for "does the record say X" checks. */
  async savedTranscriptText(id = this.projectId()): Promise<string> {
    return JSON.stringify((await this.savedTranscript(id)) ?? {});
  }

  /** The person's messages in the saved transcript, in order, or null while there is none. */
  async savedMessages(id = this.projectId()): Promise<Array<string | undefined> | null> {
    return (await this.savedTranscript(id))?.requests?.map((r) => r.message?.text) ?? null;
  }

  /** How many answers to calls of `tool` the saved transcript holds. */
  async savedAnswers(tool: string, id = this.projectId()): Promise<number> {
    const parts = ((await this.savedTranscript(id))?.requests ?? []).flatMap(
      (r) => r.response ?? [],
    );
    return parts.filter((p) => p.kind === "tool_result" && p.name === tool).length;
  }
}

export const test = base.extend<{ qa: AgentRig; testClock: void }>({
  // Before the other fixtures, the page among them: their setting up counts against the test's limit too (appReady.ts).
  testClock: [
    async ({}, use, info) => {
      testStarted(info);
      await use();
    },
    { auto: true },
  ],
  qa: async ({ page }, use, info) => {
    const home = claimQaHome(info);
    const server = await FakeArtDaddy.start();
    const shell = await QaShell.create(home);
    await shell.install(page, server.origin, APP_VERSION);
    const rig = new AgentRig(page, server, shell, info);
    const paths = watchPaths(shell);
    try {
      await use(rig);
    } finally {
      await info.attach("fake-server-requests.json", {
        body: JSON.stringify(
          server.seen.map((s) => ({ ...s, body: summarize(s.body) })),
          null,
          2,
        ),
        contentType: "application/json",
      });
      await info.attach("qa-shell.json", {
        body: JSON.stringify(
          {
            unknown: [...shell.unknown],
            blocked: [...shell.blocked],
            sidecarRuns: shell.sidecarRuns,
            calls: shell.calls,
          },
          null,
          2,
        ),
        contentType: "application/json",
      });
      shell.dispose();
      await server.stop();
      if (process.env.QA_AGENT_DEBUG) {
        console.log(
          "[qa] server:",
          server.seen.map((s) => `${s.method} ${s.path} ${s.status ?? ""} ${s.end ?? ""}`),
        );
        console.log("[qa] shell unknown:", [...shell.unknown]);
        console.log(
          "[qa] shell errors:",
          shell.calls.filter((c) => c.error).map((c) => `${c.cmd}: ${c.error}`),
        );
      }
    }
    const failures = [
      server.unscripted.length
        ? new Error(
            `the app sent ${server.unscripted.length} model round(s) no reply was scripted for: ` +
              "an extra round (a duplicate, an unasked retry) or a test that forgot to script one",
          )
        : null,
      server.unmodelledError(),
      paths.error(),
    ].filter((e): e is Error => e !== null);
    checkKnownBug(info, failures);
    if (failures.length > 1) throw new Error(failures.map((e) => e.message).join("\n"));
    if (failures.length) throw failures[0];
  },
});

/** A request body small enough to attach: long strings (pictures, history) are cut. */
function summarize(body: unknown): unknown {
  return JSON.parse(
    JSON.stringify(body ?? null, (_k, v) =>
      typeof v === "string" && v.length > 400 ? `${v.slice(0, 400)}… (${v.length} chars)` : v,
    ),
  );
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export { expect };

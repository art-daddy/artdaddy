// What the person has typed and not sent stays in the box until they send it or clear it (art-daddy/backlog#921), the
// way a person meets it: type in the assistant's box (or Home's prompt), leave by every road the app has (the profile and
// Back, the Credits screen and Back, the Assistant hidden and shown, another chat from the history and back), and the
// words are there as typed, spaces and line breaks included, with the file attached; Send still sends them and empties the
// box, and each chat keeps its own. Billing off and on. Judged on the screen and on what the app sent to the fake server;
// nothing reaches a model, a vendor or a payment provider.
import { readFileSync } from "node:fs";
import path from "node:path";

import { PLANS_SCREEN } from "../../../src/lib/outOfCredits";
import { say } from "./lib/reply";
import { expect, test, type AgentRig } from "./lib/qa";

const STILL = path.resolve("e2e/ui/agent-and-models/fixtures/media/still.png");
/** Words as a person leaves them: a space before, a line break, a space after. */
const DRAFT = " Cut the intro to five seconds,\nthen put the logo at the end ";

const samples = (
  JSON.parse(readFileSync(path.resolve("src/billing/fixtures/server.json"), "utf8")) as {
    samples: Record<string, unknown>;
  }
).samples;

/** A picture of the whole window, kept with the test's results. */
const picture = (qa: AgentRig, name: string) =>
  qa.page.screenshot({ path: test.info().outputPath(`${name}.png`) });

async function accountMenu(qa: AgentRig): Promise<void> {
  await qa.page.locator('button[aria-haspopup="menu"]', { hasText: "QA" }).click();
  await expect(qa.page.getByRole("menuitem", { name: "Profile", exact: true })).toBeVisible();
}

/** Account menu > Profile. */
async function openProfile(qa: AgentRig): Promise<void> {
  await accountMenu(qa);
  await qa.page.getByRole("menuitem", { name: "Profile", exact: true }).click();
  await expect(
    qa.page.getByRole("heading", { level: 2, name: "Credits", exact: true }),
  ).toBeVisible({ timeout: 10_000 });
}

/** The page's Go back, to the open project. */
async function backToProject(qa: AgentRig): Promise<void> {
  await qa.page.getByRole("button", { name: "Go back", exact: true }).click();
  await expect(qa.composer).toBeEnabled({ timeout: 30_000 });
}

/** What each model round carried as the person's message: their words, then the notes the app adds below them on the
 *  first round of a chat (the files attached, the project's state). */
const sentTexts = (qa: AgentRig): string[] =>
  qa.server
    .modelRounds()
    .map((r) => (r.body as { round_input?: { user_text?: string } })?.round_input?.user_text ?? "");

/** The person's words in a round's message, without the app's notes. */
const wordsOf = (text: string): string =>
  text.split(/\n\n(?=Attached file\(s\)|\[Project state)/)[0].trim();

async function newChat(qa: AgentRig, leaving: string): Promise<void> {
  await qa.pane.getByRole("button", { name: "New chat", exact: true }).click();
  await expect(qa.pane.getByText(leaving, { exact: true })).toHaveCount(0, { timeout: 15_000 });
}

/** Chat history > the put-away chat whose first message is `title`; it is on screen when this returns. */
async function openChat(qa: AgentRig, title: string): Promise<void> {
  await qa.pane.getByRole("button", { name: "Chat history", exact: true }).click();
  const list = qa.page.getByRole("group", { name: "Chats in this project" });
  await list.getByRole("button", { name: new RegExp(`^${title}`) }).click();
  await expect(list).toHaveCount(0, { timeout: 15_000 });
  await expect(qa.pane.getByText(title, { exact: true }).first()).toBeVisible({ timeout: 15_000 });
  await expect(qa.composer).toBeEnabled();
}

test.describe("what is typed and not sent stays in the box", () => {
  test.setTimeout(180_000);

  test("billing off: after the profile and Back the words and the file are still there, and Send sends them", async ({
    qa,
  }) => {
    qa.server.script(say("Done."));
    await qa.openProject();
    await qa.composer.fill(DRAFT);
    await qa.attach(STILL);
    await picture(qa, "off-1-typed");

    await openProfile(qa);
    await picture(qa, "off-2-profile");
    await backToProject(qa);
    await expect(qa.composer).toHaveValue(DRAFT);
    await expect(qa.pane.getByText("still.png", { exact: true })).toBeVisible();
    await picture(qa, "off-3-back");

    await qa.sendButton.click();
    await expect(qa.composer).toHaveValue("");
    await qa.idle();
    const sent = sentTexts(qa);
    expect(sent.map(wordsOf)).toEqual([DRAFT.trim()]);
    expect(sent[0]).toContain("image (still.png)"); // the file kept with the words went with them
    // Sent is sent: the box made again starts empty.
    await openProfile(qa);
    await backToProject(qa);
    await expect(qa.composer).toHaveValue("");
  });

  test("billing on: the Credits screen and Back, and the profile and Back, keep the words", async ({
    qa,
  }) => {
    qa.server.usage = { ...qa.server.usage, billing: "test" };
    qa.server.billingAnswer = (method, p) => {
      if (method === "GET" && p === "/billing/plans") return { status: 200, body: samples.plans };
      if (p === "/billing/state" || p === "/billing/refresh")
        return { status: 200, body: samples.state_new };
      return { status: 404, body: { detail: "Not Found" } };
    };
    await qa.openProject();
    await qa.composer.fill(DRAFT);

    await accountMenu(qa);
    await qa.page.getByRole("menuitem", { name: PLANS_SCREEN, exact: true }).click();
    await expect(qa.page.getByRole("heading", { name: "Choose a plan" })).toBeVisible({
      timeout: 15_000,
    });
    await backToProject(qa);
    await expect(qa.composer).toHaveValue(DRAFT);

    await openProfile(qa);
    await backToProject(qa);
    await expect(qa.composer).toHaveValue(DRAFT);
    await picture(qa, "on-back");
  });

  test("hiding the Assistant and showing it again keeps the words", async ({ qa }) => {
    await qa.openProject();
    await qa.composer.fill(DRAFT);
    await qa.page.getByRole("button", { name: "hide Assistant", exact: true }).click();
    await expect(qa.composer).toHaveCount(0);
    await picture(qa, "pane-1-hidden");
    await qa.page.getByRole("button", { name: "View", exact: true }).click();
    // The item's name carries its shortcut after the words.
    await qa.page.getByRole("button", { name: /^Show Assistant/ }).click();
    await expect(qa.composer).toHaveValue(DRAFT);
    await picture(qa, "pane-2-shown");
  });

  test("each chat keeps its own: another chat from the history and back", async ({ qa }) => {
    qa.server.script(say("Done."), say("Done."), say("Done."));
    await qa.openProject();
    await qa.send("Cut the intro");
    await qa.idle();
    await newChat(qa, "Cut the intro");
    await qa.send("Add music");
    await qa.idle();

    await qa.composer.fill("louder at the end");
    await openChat(qa, "Cut the intro");
    await expect(qa.composer).toHaveValue("");
    await qa.composer.fill("and trim the outro");
    await picture(qa, "chats-1-first-chat");

    await openChat(qa, "Add music");
    await expect(qa.composer).toHaveValue("louder at the end");
    await picture(qa, "chats-2-second-chat");

    await openChat(qa, "Cut the intro");
    await expect(qa.composer).toHaveValue("and trim the outro");
    await qa.sendButton.click();
    await expect(qa.composer).toHaveValue("");
    await qa.idle();
    expect(sentTexts(qa).map(wordsOf)).toEqual([
      "Cut the intro",
      "Add music",
      "and trim the outro",
    ]);
    // The other chat's words are still its own.
    await openChat(qa, "Add music");
    await expect(qa.composer).toHaveValue("louder at the end");
  });

  test("Home: after the profile and Back the prompt and its shape are still there", async ({
    qa,
  }) => {
    await qa.open();
    const prompt = qa.page.getByLabel("Describe what you want to make");
    const aspect = qa.page.getByLabel("Aspect", { exact: true });
    await prompt.fill(DRAFT);
    await aspect.selectOption("9:16");
    await openProfile(qa);
    await qa.page.getByRole("button", { name: "Go back", exact: true }).click();
    await expect(prompt).toHaveValue(DRAFT);
    await expect(aspect).toHaveValue("9:16");
    await picture(qa, "home-back");
  });
});

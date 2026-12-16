// The context ring under the message box, as a person meets it (art-daddy/backlog#229): how full the
// chat's context window is, read from the server's own account of each round; the credits the chat has
// used; amber, then red, as the window fills; the details' "Start a new chat"; and all of it kept with
// the chat. Beside it, the effort panel's longer sessions (1M): shown, not yet on offer. Judged on the
// screen and on what the app sent. The answers are scripted (fixtures/replies/windowAccount.ts), so
// nothing reaches a model.
import { plainText } from "./fixtures/replies/plainText";
import { REFUSAL_SENTENCE, refusal } from "./fixtures/replies/refusal";
import {
  answerWithAccount,
  heldAnswerWithAccount,
  type Account,
} from "./fixtures/replies/windowAccount";
import type { Reply } from "./lib/reply";
import { expect, test, type AgentRig } from "./lib/qa";
import { askImage } from "../generation/fixtures/replies/generate";
import { test as withGeneration } from "../generation/lib/gen";
import { imageAnswer } from "../generation/lib/genDesk";

/** One exchange: the person asks, the scripted answer comes with its account, and the turn ends. */
async function exchange(qa: AgentRig, n: number, account: Account): Promise<void> {
  qa.server.script(answerWithAccount(`Answer ${n}.`, account));
  await qa.send(`Question ${n}`);
  await expect(qa.reply(`Answer ${n}.`)).toBeVisible({ timeout: 15_000 });
  await qa.idle();
}

/** What a round asked for, less the conversation itself (the message, the history, its pictures and
 *  the provider's chain). */
const CONVERSATION = new Set([
  "round_input",
  "transcript",
  "history_frames",
  "attachments",
  "provider_snapshot",
]);
function settingsOf(body: unknown): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries((body ?? {}) as Record<string, unknown>).filter(([k]) => !CONVERSATION.has(k)),
  );
}

test.describe("the context ring", () => {
  test.setTimeout(90_000);

  test("reads the window as the server counted it, never an estimate, and adds up the chat's credits round by round", async ({
    qa,
  }) => {
    await qa.openProject();
    const details = qa.contextDetails;
    // A new chat: nothing in the window, nothing spent, nothing to put away yet.
    await expect(qa.contextRing).toHaveText("0%");
    await qa.openContextRing();
    await expect(details.getByText("0 / 272K · 0%", { exact: true })).toBeVisible();
    await expect(qa.chatCredits).toHaveText("0");
    await expect(details.getByRole("button", { name: "Start a new chat" })).toBeDisabled();
    await qa.closeContextRing();

    await exchange(qa, 1, { inWindow: 61_000, credits: 1.2 });
    await expect(qa.contextRing).toHaveText("22%");
    await expect(qa.contextRing).toHaveAccessibleName("Context window: 61K of 272K used (22%)");

    // A long reply the server carried on once: its two calls read 208K together, but the window holds
    // what the last one read, 104K. The ring shows that, as the server counted it: not the sum, and
    // no "about".
    await exchange(qa, 2, { inWindow: 104_213, readInAll: 208_426, continued: 1, credits: 0.4 });
    await expect(qa.contextRing).toHaveText("38%");
    await expect(qa.contextRing).toHaveAccessibleName("Context window: 104K of 272K used (38%)");

    // Resting the pointer on the ring opens its details; taking it away closes them.
    await qa.contextRing.hover();
    await expect(details).toBeVisible();
    await expect(details.getByText("104K / 272K · 38%", { exact: true })).toBeVisible();
    await expect(
      details.getByRole("img", { name: "104K in use, 32K kept for the reply" }),
    ).toBeVisible();
    await expect(qa.chatCredits).toHaveText("1.6");
    await expect(details.getByRole("button", { name: "Start a new chat" })).toBeEnabled();
    const pane = await qa.pane.boundingBox();
    if (!pane) throw new Error("the assistant pane has no box");
    await qa.page.mouse.move(pane.x + 8, pane.y + 8);
    await expect(details).toHaveCount(0);
  });

  test("measures against the window the server gives, also when it is not 272K", async ({ qa }) => {
    await qa.openProject();
    // The window comes from the server, never from a table in the app: a model with a smaller window
    // (128K, 16K of it kept for the reply) is measured against its own.
    await exchange(qa, 1, { inWindow: 64_000, window: 128_000, replyReserve: 16_384 });
    await expect(qa.contextRing).toHaveText("50%");
    await expect(qa.contextRing).toHaveAccessibleName("Context window: 64K of 128K used (50%)");
    const details = await qa.openContextRing();
    await expect(details.getByText("64K / 128K · 50%", { exact: true })).toBeVisible();
    await expect(
      details.getByRole("img", { name: "64K in use, 16K kept for the reply" }),
    ).toBeVisible();
  });

  // Judged on the colours the browser drew, not on class names: a test that read the classes passed with the CSS rules
  // behind them gone. The colours are the approved design's (mockups-final.html): grey #A3A3A3 with a #D4D4D4 arc, then
  // the warning colour #FBBF24 and the error colour #F87171 for both the figure and the arc.
  test("turns amber at three quarters of the window and red at nine tenths", async ({ qa }) => {
    const GREY = { text: "rgb(163, 163, 163)", arc: "rgb(212, 212, 212)" };
    const AMBER = { text: "rgb(251, 191, 36)", arc: "rgb(251, 191, 36)" };
    const RED = { text: "rgb(248, 113, 113)", arc: "rgb(248, 113, 113)" };
    /** The colour of the ring's figure and of its arc (the second circle; the first is the track), as computed. */
    const drawn = () =>
      qa.contextRing.evaluate((ring) => {
        const arc = ring.querySelectorAll("circle")[1];
        return { text: getComputedStyle(ring).color, arc: arc ? getComputedStyle(arc).stroke : "" };
      });

    await qa.openProject();
    await exchange(qa, 1, { inWindow: 203_999 });
    await expect(qa.contextRing).toHaveText("74%");
    await expect.poll(drawn).toEqual(GREY);

    await exchange(qa, 2, { inWindow: 204_000 });
    await expect(qa.contextRing).toHaveText("75%");
    await expect.poll(drawn).toEqual(AMBER);

    await exchange(qa, 3, { inWindow: 245_000 });
    await expect(qa.contextRing).toHaveText("90%");
    await expect.poll(drawn).toEqual(RED);
  });

  test("a round refused before any answer keeps the ring at its last reading", async ({ qa }) => {
    await qa.openProject();
    await exchange(qa, 1, { inWindow: 104_213, credits: 1.2 });
    await expect(qa.contextRing).toHaveText("38%");

    qa.server.script(refusal());
    await qa.send("What is in the first frame?");
    await expect(qa.pane.getByText(REFUSAL_SENTENCE).first()).toBeVisible({ timeout: 15_000 });
    await qa.idle();
    // No model call answered, so the server gave no new account: the ring keeps what it knew, neither
    // 0% nor an estimate.
    await expect(qa.contextRing).toHaveText("38%");
    await expect(qa.contextRing).toHaveAccessibleName("Context window: 104K of 272K used (38%)");
  });

  test("a round whose charge is not known leaves the chat's credits unknown, shown as a dash, even after a later count", async ({
    qa,
  }) => {
    await qa.openProject();
    await exchange(qa, 1, { inWindow: 20_000, credits: 1.2 });
    await qa.openContextRing();
    await expect(qa.chatCredits).toHaveText("1.2");
    await qa.closeContextRing();

    // The server leaves the credits out only when it does not know the charge.
    await exchange(qa, 2, { inWindow: 30_000 });
    await qa.openContextRing();
    await expect(qa.chatCredits).toHaveText("—");
    await expect(qa.chatCredits).toHaveAttribute("title", "Not known for this chat");
    await qa.closeContextRing();

    // A count that comes later cannot make the total whole again.
    await exchange(qa, 3, { inWindow: 40_000, credits: 0.4 });
    await qa.openContextRing();
    await expect(qa.chatCredits).toHaveText("—");
  });

  test("Start a new chat in the details waits while the assistant works, then puts the chat away and starts an empty one", async ({
    qa,
  }) => {
    await qa.openProject();
    const details = qa.contextDetails;
    qa.server.script(
      heldAnswerWithAccount("Looking at the cuts now.", { inWindow: 104_213, credits: 1.2 }),
    );
    await qa.send("How do the cuts look?");
    await expect.poll(() => qa.server.modelRounds()[0]?.holding ?? false).toBe(true);
    // While the assistant works, the chat can be neither put away (its turn would go with it) nor
    // compacted.
    await qa.openContextRing();
    await expect(details.getByRole("button", { name: "Start a new chat" })).toBeDisabled();
    await expect(details.getByRole("button", { name: "Compact now" })).toBeDisabled();
    await qa.closeContextRing();
    qa.server.release();
    await expect(qa.reply("Looking at the cuts now.")).toBeVisible({ timeout: 15_000 });
    await qa.idle();
    await expect(qa.contextRing).toHaveText("38%");

    await qa.openContextRing();
    await details.getByRole("button", { name: "Start a new chat" }).click();
    await expect(qa.pane.getByText("Ask anything, or start with:")).toBeVisible({
      timeout: 10_000,
    });
    await expect(qa.reply("Looking at the cuts now.")).toHaveCount(0);
    await expect(details).toHaveCount(0);
    // The new chat starts empty: nothing in its window, nothing spent.
    await expect(qa.contextRing).toHaveText("0%");
    await expect(qa.contextRing).toHaveAccessibleName("Context window: 0 of 272K used (0%)");
    await qa.openContextRing();
    await expect(qa.chatCredits).toHaveText("0");
    // Putting the chat away asked the model nothing.
    expect(qa.server.modelRounds()).toHaveLength(1);
  });

  test("is kept with the chat: after a restart the ring and the chat's credits read as they did", async ({
    qa,
  }) => {
    const id = await qa.openProject();
    await exchange(qa, 1, { inWindow: 104_213, readInAll: 208_426, continued: 1, credits: 1.6 });
    await expect(qa.contextRing).toHaveText("38%");
    // The answer is saved with the chat's figures: quit once it is on disk.
    await expect.poll(() => qa.savedTranscriptText(id), { timeout: 10_000 }).toContain("Answer 1.");

    expect(await qa.reopen()).toBe(id);
    await expect(qa.reply("Answer 1.")).toBeVisible({ timeout: 20_000 });
    // As the server counted it, not estimated again from what the round read in all (that would read
    // about 208K, 76%).
    await expect(qa.contextRing).toHaveText("38%");
    await expect(qa.contextRing).toHaveAccessibleName("Context window: 104K of 272K used (38%)");
    const details = await qa.openContextRing();
    await expect(details.getByText("104K / 272K · 38%", { exact: true })).toBeVisible();
    await expect(qa.chatCredits).toHaveText("1.6");
  });
});

test.describe("longer sessions in the effort panel", () => {
  test.setTimeout(90_000);

  test("1M is shown but cannot be chosen, and pressing it changes nothing the next round asks for", async ({
    qa,
  }) => {
    qa.server.script(plainText("First answer."));
    await qa.openProject();
    await qa.send("First question");
    await expect(qa.reply("First answer.")).toBeVisible({ timeout: 15_000 });
    await qa.idle();

    const panel = await qa.openEffortPanel();
    const sizes = panel.getByRole("radiogroup", { name: "Context size", exact: true });
    const standard = sizes.getByRole("radio", { name: "272K", exact: true });
    const longer = sizes.getByRole("radio", { name: /^1M/ });
    await expect(standard).toBeChecked();
    await expect(longer).not.toBeChecked();
    await expect(longer).toBeDisabled();
    await expect(longer).toContainText("Higher cost");
    await expect(
      panel.getByText("Higher cost: about 2x per step above 272K", { exact: true }),
    ).toBeVisible();
    await expect(
      panel.getByText("Longer sessions, available when our quota allows.", { exact: true }),
    ).toBeVisible();

    // Pressed anyway, it chooses nothing.
    await longer.click({ force: true });
    await expect(longer).not.toBeChecked();
    await expect(standard).toBeChecked();
    await qa.closeEffortPanel();
    await expect(qa.effortButton).toHaveAccessibleName("Effort and context size: Medium · 272K");

    qa.server.script(plainText("Second answer."));
    await qa.send("Second question");
    await expect(qa.reply("Second answer.")).toBeVisible({ timeout: 15_000 });
    await qa.idle();
    // The round after the press asks for just what the one before it did: only the conversation
    // grew.
    const rounds = qa.server.modelRounds();
    expect(rounds).toHaveLength(2);
    expect(settingsOf(rounds[1].body)).toEqual(settingsOf(rounds[0].body));
  });
});

// The chat's credits count what its paid tools were charged, not only its rounds (review of #180, finding 3): the whole path,
// from the order the server charged to the ring's details. The round that asked for the picture was charged 1 credit, the rounds
// after it nothing, and the picture's order 24.
withGeneration.describe("the chat's credits with a picture it made", () => {
  withGeneration.setTimeout(120_000);

  /** The same scripted round, charged `credits`. */
  const charged = (reply: Reply, credits: number): Reply =>
    reply.kind !== "stream"
      ? reply
      : {
          ...reply,
          steps: reply.steps.map((step) =>
            "result" in step
              ? { ...step, result: { ...step.result, usage: { ...step.result.usage, credits } } }
              : step,
          ),
        };

  withGeneration(
    "add what the picture's order was charged to the rounds' credits once it is made: 1 and 24 make 25",
    async ({ qa, gen }) => {
      gen.desk.next("generate_image", { kind: "order", answer: imageAnswer() });
      qa.server.script(
        charged(askImage(), 1),
        answerWithAccount("The picture is on its way.", { inWindow: 20_000, credits: 0 }),
      );
      await qa.openProject();
      await qa.pickMode("Auto");
      await qa.send("Make an opening picture of a paper boat");
      await expect(qa.reply("The picture is on its way.")).toBeVisible({ timeout: 20_000 });
      await qa.idle();
      // While the picture is being made nothing is charged for it yet: the chat has used its round's 1 credit.
      await qa.openContextRing();
      await expect(qa.chatCredits).toHaveText("1");
      await qa.closeContextRing();

      // The server makes it and charges its order 24 credits; the app collects it and wakes the assistant, whose round costs
      // nothing.
      qa.server.script(
        answerWithAccount("Your picture is ready.", { inWindow: 21_000, credits: 0 }),
      );
      gen.desk.finish(undefined, 24);
      await expect(qa.reply("Your picture is ready.")).toBeVisible({ timeout: 30_000 });
      await qa.idle();
      await qa.openContextRing();
      await expect(qa.chatCredits).toHaveText("25");
    },
  );
});

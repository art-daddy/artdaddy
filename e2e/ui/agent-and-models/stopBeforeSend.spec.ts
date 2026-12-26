// Stop pressed before the message is sent (art-daddy/backlog#1114). A turn first waits on the app
// itself (the tool host, a read of the project, the mentioned clips), and Stop in that window must
// end it: nothing is sent, the message stays in the chat, and the model is never given its words.
// Here the app's reads of the project's files are held, as a slow disk would hold them, so the
// window lasts as long as the test needs. A message that reached the server is kept, as before.
import path from "node:path";
import { performance } from "node:perf_hooks";

import type { Locator } from "@playwright/test";

import { addTitle } from "./fixtures/replies/addTitle";
import { plainText } from "./fixtures/replies/plainText";
import { type AgentRig, expect, test } from "./lib/qa";
import {
  callTools,
  httpAnswer,
  type Reply,
  type Round,
  say,
  stream,
  textResult,
} from "./lib/reply";
import { inBrowser, record } from "./lib/waits";

const STILL = path.resolve("e2e/ui/agent-and-models/fixtures/media/still.png");
const STOPPED = "Cut the zebra intro down to two seconds";
const NEXT = "Actually, make the zebra intro three seconds";
const EARLIER = "What is on my timeline?";

type Body = {
  round_input?: { user_text?: string };
  transcript?: { requests?: Array<{ message?: { text?: string; attachments?: unknown[] } }> };
};

/** What the app sent for each model round, in order. */
const sent = (qa: AgentRig): Body[] => qa.server.modelRounds().map((r) => (r.body ?? {}) as Body);

/** The first line of each round's new message, "" for a round that only carries tool results. */
const asked = (qa: AgentRig): string[] =>
  sent(qa).map((b) => (b.round_input?.user_text ?? "").split("\n")[0]);

/** Answers whatever round comes: an app that does send the stopped message gets an answer too, so a
 *  test then says what the person would see. */
const answer = (round: Round): Reply => say(`Reply to: ${round.userText.split("\n")[0]}`);

/** Make the app's reads of the project's own files wait, as a slow disk would, until `release()`. */
function holdProjectReads(qa: AgentRig): { waiting(): number; release(): void } {
  const shell = qa.shell;
  const original = shell.handle.bind(shell);
  let open = (): void => {};
  const gate = new Promise<void>((resolve) => (open = resolve));
  let holding = true;
  let held = 0;
  shell.handle = async (cmd, json) => {
    if (holding && /^plugin:fs\|read_(text_)?file$/.test(cmd)) {
      const file = String((JSON.parse(json) as { path?: unknown } | null)?.path ?? "");
      if (/\/internals\/(project|timeline)\.json$/.test(file)) {
        held += 1;
        await gate;
      }
    }
    return original(cmd, json);
  };
  return {
    waiting: () => held,
    release() {
      holding = false;
      open();
    },
  };
}

/** Send `words` while the app's reads are held, press Stop, let the reads through, and wait until
 *  the chat is idle. Nothing may have been sent for them. */
async function sendAndStopBeforeItGoes(
  qa: AgentRig,
  words: string,
  press: (stop: Locator) => Promise<void> = (stop) => stop.click(),
): Promise<void> {
  const rounds = qa.server.modelRounds().length;
  const reads = holdProjectReads(qa);
  await qa.send(words);
  await expect.poll(reads.waiting).toBeGreaterThan(0);
  const pressed = performance.now();
  await press(qa.stopButton);
  await expect
    .soft(qa.stopButton, "Stop did not end the turn while the app was still reading the project")
    .toHaveCount(0, { timeout: 3_000 });
  if ((await qa.stopButton.count()) === 0)
    record(
      inBrowser("Stop before the message is sent: the turn is over"),
      performance.now() - pressed,
    );
  reads.release();
  await qa.idle();
  // A request still to be made would go out as soon as its read came back.
  await qa.page.waitForTimeout(1_000);
  expect.soft(qa.server.modelRounds().length, "the stopped message was sent").toBe(rounds);
}

test.describe("Stop pressed before the message is sent", () => {
  test.setTimeout(90_000);

  test("the first message: Stop ends it at once, and the next one brings the project, not its words", async ({
    qa,
  }) => {
    qa.server.script(answer, answer);
    const id = await qa.openProject();
    await sendAndStopBeforeItGoes(qa, STOPPED);
    await expect(qa.pane.getByText(STOPPED, { exact: true })).toBeVisible();
    await expect(qa.pane.getByRole("alert")).toHaveCount(0);
    await expect.poll(() => qa.savedMessages(id)).toEqual([STOPPED]);

    await qa.send(NEXT);
    await expect(qa.reply(`Reply to: ${NEXT}`)).toBeVisible({ timeout: 15_000 });
    await qa.idle();
    expect(asked(qa)).toEqual([NEXT]);
    const [round] = sent(qa);
    expect(JSON.stringify(round)).not.toContain(STOPPED);
    // The stopped message never showed the model the project, so this one does.
    expect(round.round_input?.user_text).toContain("[Project state");
  });

  test("a later message, stopped with a double click: no later round of the chat carries its words", async ({
    qa,
  }) => {
    const router = (round: Round): Reply => {
      if (round.userText.startsWith(NEXT))
        return callTools([{ name: "get_timeline", arguments: {} }]);
      return round.toolResults.length ? say("The timeline is empty.") : answer(round);
    };
    qa.server.script(router, router, router, router);
    await qa.openProject();
    await qa.send(EARLIER);
    await expect(qa.reply(`Reply to: ${EARLIER}`)).toBeVisible({ timeout: 15_000 });
    await qa.idle();
    await sendAndStopBeforeItGoes(qa, STOPPED, (stop) => stop.dblclick());
    await expect(qa.pane.getByText(STOPPED, { exact: true })).toHaveCount(1);

    await qa.send(NEXT);
    await expect(qa.reply("The timeline is empty.")).toBeVisible({ timeout: 15_000 });
    await qa.idle();
    expect(asked(qa)).toEqual([EARLIER, NEXT, ""]);
    for (const round of sent(qa).slice(1)) {
      expect(JSON.stringify(round)).not.toContain(STOPPED);
      expect(round.transcript?.requests?.[0]?.message?.text).toContain(EARLIER);
    }
    // Nothing changed outside the chat since the earlier message showed the project.
    expect(sent(qa)[1].round_input?.user_text).not.toContain("[Project state");
  });

  test("a new message sent while the stopped one is still being made ready: only the new one goes", async ({
    qa,
  }) => {
    qa.server.script(answer, answer);
    await qa.openProject();
    const reads = holdProjectReads(qa);
    await qa.send(STOPPED);
    await expect.poll(reads.waiting).toBeGreaterThan(0);
    await qa.stopButton.click();
    await expect(qa.stopButton).toHaveCount(0, { timeout: 3_000 });
    await qa.send(NEXT);
    reads.release();
    await expect(qa.reply(`Reply to: ${NEXT}`)).toBeVisible({ timeout: 15_000 });
    await qa.idle();
    await qa.page.waitForTimeout(1_000);
    expect(asked(qa)).toEqual([NEXT]);
    expect(JSON.stringify(sent(qa))).not.toContain(STOPPED);
  });

  test("Stop clicked the moment it appears sends nothing", async ({ qa }) => {
    qa.server.script(answer, answer);
    await qa.openProject();
    await qa.composer.fill(STOPPED);
    await qa.page.evaluate(() => {
      const watch = new MutationObserver(() => {
        const stop = [...document.querySelectorAll("button")].find(
          (b) => b.textContent?.trim() === "⏹ Stop",
        );
        if (!stop) return;
        watch.disconnect();
        stop.click();
      });
      watch.observe(document.body, { subtree: true, childList: true });
    });
    await qa.sendButton.click();
    await expect(qa.pane.getByText(STOPPED, { exact: true })).toBeVisible();
    await qa.idle();
    await qa.page.waitForTimeout(1_500);
    expect.soft(qa.server.modelRounds().length, "the stopped message was sent").toBe(0);

    await qa.send(NEXT);
    await expect(qa.reply(`Reply to: ${NEXT}`)).toBeVisible({ timeout: 15_000 });
    await qa.idle();
    expect(asked(qa)).toEqual([NEXT]);
    expect(JSON.stringify(sent(qa))).not.toContain(STOPPED);
  });

  test("Continue under a cut reply, stopped before it goes: the model is never told to carry on", async ({
    qa,
  }) => {
    const HALF = "Your timeline has one title, and then";
    const cut = stream("cuts its reply at the length limit", {
      result: { ...textResult(HALF), finish_reason: "max_output_tokens" },
    });
    qa.server.script(cut, answer, answer);
    await qa.openProject();
    await qa.send(EARLIER);
    const carryOn = qa.pane.getByRole("button", { name: "Continue", exact: true });
    await expect(carryOn).toBeVisible({ timeout: 15_000 });
    await qa.idle();

    const reads = holdProjectReads(qa);
    await carryOn.click();
    await expect.poll(reads.waiting).toBeGreaterThan(0);
    await qa.stopButton.click();
    await expect(qa.stopButton).toHaveCount(0, { timeout: 3_000 });
    reads.release();
    await qa.idle();
    await qa.page.waitForTimeout(1_000);
    expect.soft(qa.server.modelRounds().length, "the stopped Continue was sent").toBe(1);
    await expect(qa.pane.getByRole("alert")).toHaveCount(0);

    await qa.send(NEXT);
    await expect(qa.reply(`Reply to: ${NEXT}`)).toBeVisible({ timeout: 15_000 });
    await qa.idle();
    expect(asked(qa)).toEqual([EARLIER, NEXT]);
    const round = sent(qa).at(-1)!;
    expect(JSON.stringify(round)).not.toContain("Carry on from exactly where it stopped");
    expect(JSON.stringify(round.transcript)).toContain(HALF);
  });

  test("with a file attached: the file stays with the chat and reaches the model without the words", async ({
    qa,
  }) => {
    qa.server.script(answer, answer);
    const id = await qa.openProject();
    await qa.attach(STILL);
    await sendAndStopBeforeItGoes(qa, STOPPED);
    await qa.send(NEXT);
    await expect(qa.reply(`Reply to: ${NEXT}`)).toBeVisible({ timeout: 15_000 });
    await qa.idle();
    expect(asked(qa)).toEqual([NEXT]);
    const [round] = sent(qa);
    expect(JSON.stringify(round)).not.toContain(STOPPED);
    // The chat's requests end with this one; before it, the stopped turn keeps only its file.
    const earlier = (round.transcript?.requests ?? []).slice(0, -1);
    expect(earlier.map((r) => r.message?.text)).toEqual([expect.stringContaining("still.png")]);
    expect(earlier[0].message?.attachments).toHaveLength(1);
    expect(await qa.savedAssets(id)).toHaveLength(1);
  });

  test("after an edit by hand, the message after a stopped one still tells the model about it", async ({
    qa,
  }) => {
    qa.server.script(addTitle("Summer in the hills"), plainText("The title is on."));
    const id = await qa.openProject();
    await qa.send("Put a title at the start");
    await expect(qa.reply("The title is on.")).toBeVisible({ timeout: 15_000 });
    await qa.idle();
    const clips = async () =>
      ((await qa.savedTimeline(id))?.tracks ?? []).flatMap((t) => t.clips ?? []);
    await expect.poll(async () => (await clips()).length).toBe(1);
    const title = String((await clips())[0].id);
    await qa.timelineClip(title).click();
    await qa.page.keyboard.press("Delete");
    await expect(qa.timelineClip(title)).toHaveCount(0);
    await expect.poll(async () => (await clips()).length).toBe(0);

    qa.server.script(answer, answer);
    await sendAndStopBeforeItGoes(qa, STOPPED);
    await qa.send(NEXT);
    await expect(qa.reply(`Reply to: ${NEXT}`)).toBeVisible({ timeout: 15_000 });
    await qa.idle();
    expect(asked(qa).slice(2)).toEqual([NEXT]);
    const last = sent(qa).at(-1)!;
    expect(JSON.stringify(last)).not.toContain(STOPPED);
    expect(last.round_input?.user_text).toMatch(/\[Project state|changed outside this chat/);
  });

  test("after quitting and reopening, the stopped message is still shown and still left out", async ({
    qa,
  }) => {
    qa.server.script(answer, answer);
    const id = await qa.openProject();
    await sendAndStopBeforeItGoes(qa, STOPPED);
    // The end of the stopped turn is on disk before the app is closed.
    await expect
      .poll(async () => (await qa.savedTranscript(id))?.requests?.map((r) => Boolean(r.unfinished)))
      .toEqual([false]);
    expect(await qa.reopen()).toBe(id);
    await expect(qa.pane.getByText(STOPPED, { exact: true })).toBeVisible({ timeout: 15_000 });

    await qa.send(NEXT);
    await expect(qa.reply(`Reply to: ${NEXT}`)).toBeVisible({ timeout: 15_000 });
    await qa.idle();
    expect(asked(qa)).toEqual([NEXT]);
    expect(JSON.stringify(sent(qa))).not.toContain(STOPPED);
  });
});

test.describe("Stop while the server has not answered", () => {
  test.setTimeout(90_000);

  const BUSY = httpAnswer(429, { error: "account_busy", retry_after_s: 10 });

  test("the server said it is busy (nothing ran): the stopped words are left out", async ({
    qa,
  }) => {
    qa.server.script(BUSY, answer, answer);
    await qa.openProject();
    await qa.send(STOPPED);
    await expect(qa.pane.getByRole("status")).toHaveText("Waiting for your last request…");
    await qa.stopButton.click();
    await expect(qa.stopButton).toHaveCount(0, { timeout: 3_000 });
    await qa.send(NEXT);
    await expect(qa.reply(`Reply to: ${NEXT}`)).toBeVisible({ timeout: 15_000 });
    await qa.idle();
    expect(asked(qa)).toEqual([STOPPED, NEXT]);
    expect(JSON.stringify(sent(qa)[1])).not.toContain(STOPPED);
  });

  test("a gateway failed the first try, so the server may have it: a busy answer to the next does not take it back", async ({
    qa,
  }) => {
    qa.server.script(httpAnswer(503, "upstream is restarting"), BUSY, answer);
    await qa.openProject();
    await qa.send(STOPPED);
    await expect(qa.pane.getByRole("status")).toHaveText("Waiting for your last request…", {
      timeout: 15_000,
    });
    expect(qa.server.modelRounds()).toHaveLength(2);
    await qa.stopButton.click();
    await qa.idle();
    await qa.send(NEXT);
    await expect(qa.reply(`Reply to: ${NEXT}`)).toBeVisible({ timeout: 15_000 });
    await qa.idle();
    expect(sent(qa)[2].transcript?.requests?.[0]?.message?.text).toContain(STOPPED);
  });

  test("Stop while the model is thinking keeps the message: it reached the server", async ({
    qa,
  }) => {
    qa.server.script(stream("takes the request and says nothing yet", { hang: true }), answer);
    await qa.openProject();
    await qa.send(STOPPED);
    await expect.poll(() => qa.server.modelRounds()[0]?.holding).toBe(true);
    await qa.stopButton.click();
    await qa.idle();
    await qa.send(NEXT);
    await expect(qa.reply(`Reply to: ${NEXT}`)).toBeVisible({ timeout: 15_000 });
    await qa.idle();
    expect(sent(qa)[1].transcript?.requests?.[0]?.message?.text).toContain(STOPPED);
  });
});
